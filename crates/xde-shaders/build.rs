use std::env;
use std::fs;
use std::path::Path;

use naga::back::glsl;
use naga::back::spv;
use naga::front::wgsl;
use naga::valid::{Capabilities, ValidationFlags, Validator};

struct ShaderSpec {
    name: &'static str,
    file: &'static str,
    second_sampler: bool,
}

const SHADERS: &[ShaderSpec] = &[
    ShaderSpec {
        name: "KAWASE_DOWN",
        file: "wgsl/kawase_down.wgsl",
        second_sampler: false,
    },
    ShaderSpec {
        name: "KAWASE_UP",
        file: "wgsl/kawase_up.wgsl",
        second_sampler: true,
    },
    ShaderSpec {
        name: "LIQUID_GLASS_FUSED",
        file: "wgsl/liquid_glass_fused.wgsl",
        second_sampler: true,
    },
    ShaderSpec {
        name: "ROUNDED_WINDOW",
        file: "wgsl/rounded_window.wgsl",
        second_sampler: false,
    },
    ShaderSpec {
        name: "SPOTLIGHT_LIQUID",
        file: "wgsl/spotlight_liquid.wgsl",
        second_sampler: true,
    },
    ShaderSpec {
        name: "WINDOW_SHADOW",
        file: "wgsl/window_shadow.wgsl",
        second_sampler: false,
    },
];

/// Converts Naga-validated GLSL ES 3.00 into a 100% Cogl-safe COGL_SNIPPET_HOOK_FRAGMENT pair:
/// - Flattens Naga's `struct Params { ... }; layout(std140) uniform ... { Params _group_...; };`
///   into plain top-level `uniform float <field>;` compatible with `cogl_pipeline_set_uniform_1f`.
/// - Wraps `void main()` into `vec4 xde_fs_eval(vec2 xde_uv)` so early `return;` statements
///   never bypass Cogl's trailing fragment epilogue.
/// - Emits a single-line Cogl body: `cogl_color_out = xde_fs_eval(cogl_tex_coord_in[0].xy);`.
fn adapt_glsl_for_cogl(raw_glsl: &str, has_second_sampler: bool) -> (String, String) {
    let mut param_struct_name = String::new();
    let mut ubo_var_name = String::new();
    let mut sampler0_name = String::new();
    let mut sampler1_name = String::new();
    let mut uv_var_name = String::new();
    let mut out_var_name = String::new();
    let mut param_fields: Vec<(String, String)> = Vec::new();

    // Pass 1: discover uniform struct, UBO instance var, samplers, input/output varyings
    for line in raw_glsl.lines() {
        let t = line.trim();
        if t.contains("uniform ") && t.contains("_block_") && t.contains('{') && t.contains('}') {
            // e.g. `layout(std140) uniform GlassParams_block_0Fragment { GlassParams _group_0_binding_2_fs; };`
            if let (Some(lb), Some(rb)) = (t.find('{'), t.rfind('}')) {
                let inner = t[lb + 1..rb].trim().trim_end_matches(';').trim();
                let parts: Vec<&str> = inner.split_whitespace().collect();
                if parts.len() == 2 {
                    param_struct_name = parts[0].to_string();
                    ubo_var_name = parts[1].to_string();
                }
            }
        } else if t.starts_with("uniform ") && t.contains("sampler2D ") {
            if let Some(name) = t.trim_end_matches(';').split_whitespace().last() {
                if sampler0_name.is_empty() {
                    sampler0_name = name.to_string();
                } else if has_second_sampler && sampler1_name.is_empty() {
                    sampler1_name = name.to_string();
                }
            }
        } else if t.contains(" in ") && t.ends_with(';') && uv_var_name.is_empty() {
            if let Some(name) = t.trim_end_matches(';').split_whitespace().last() {
                uv_var_name = name.to_string();
            }
        } else if t.contains(" out ") && t.ends_with(';') && out_var_name.is_empty() {
            if let Some(name) = t.trim_end_matches(';').split_whitespace().last() {
                out_var_name = name.to_string();
            }
        }
    }

    // Pass 2: collect helper declarations (stripping the param struct & UBO) and main body
    let mut decls = String::new();
    let mut main_body = String::new();
    let mut in_param_struct = false;
    let mut in_main = false;

    for line in raw_glsl.lines() {
        let t = line.trim();
        if t.starts_with("#version ") || t.starts_with("precision ") {
            continue;
        }
        if !param_struct_name.is_empty() && t == format!("struct {param_struct_name} {{") {
            in_param_struct = true;
            continue;
        }
        if in_param_struct {
            if t == "};" {
                in_param_struct = false;
            } else if !t.is_empty() {
                let parts: Vec<&str> = t.trim_end_matches(';').split_whitespace().collect();
                if parts.len() == 2 {
                    param_fields.push((parts[0].to_string(), parts[1].to_string()));
                }
            }
            continue;
        }
        if t.contains("_block_") && t.contains("uniform ") {
            continue;
        }
        if t.starts_with("uniform ") && t.contains("sampler2D ") {
            continue;
        }
        if !in_main && (t.contains(" in ") || t.contains(" out ")) && t.ends_with(';') {
            continue;
        }
        if t.starts_with("void main()") {
            in_main = true;
            continue;
        }

        if in_main {
            main_body.push_str(line);
            main_body.push('\n');
        } else {
            decls.push_str(line);
            decls.push('\n');
        }
    }

    // Strip final closing brace of `void main()`
    if let Some(pos) = main_body.rfind('}') {
        main_body.truncate(pos);
    }

    // Emit flattened top-level Cogl uniforms first
    let mut final_decls = String::new();
    for (ty, field) in &param_fields {
        final_decls.push_str(&format!("uniform {ty} {field};\n"));
    }
    final_decls.push('\n');
    final_decls.push_str(&decls);

    // Wrap main body into `vec4 xde_fs_eval(vec2 xde_uv)` with proper value returns
    let mut wrapped_eval = String::from("vec4 xde_fs_eval(vec2 xde_uv) {\n    vec4 xde_out = vec4(0.0);\n");
    for line in main_body.lines() {
        let mut l = line.to_string();
        if !out_var_name.is_empty() {
            l = l.replace(&out_var_name, "xde_out");
        }
        if l.trim() == "return;" {
            wrapped_eval.push_str("    return xde_out;\n");
        } else {
            wrapped_eval.push_str(&l);
            wrapped_eval.push('\n');
        }
    }
    wrapped_eval.push_str("    return xde_out;\n}\n");
    final_decls.push_str(&wrapped_eval);

    // Mechanically rewrite UBO prefix, samplers, texture() -> texture2D(), and input UV
    if !ubo_var_name.is_empty() {
        final_decls = final_decls.replace(&format!("{ubo_var_name}."), "");
    }
    if !sampler0_name.is_empty() {
        final_decls = final_decls.replace(&sampler0_name, "cogl_sampler0");
    }
    if has_second_sampler && !sampler1_name.is_empty() {
        final_decls = final_decls.replace(&sampler1_name, "cogl_sampler1");
    }
    final_decls = final_decls.replace("texture(", "texture2D(");
    if !uv_var_name.is_empty() {
        final_decls = final_decls.replace(&uv_var_name, "xde_uv");
    }

    let final_body = "cogl_color_out = xde_fs_eval(cogl_tex_coord0_in.xy) * cogl_color_in;\n".to_string();
    (final_decls, final_body)
}

fn main() {
    let out_dir = env::var("OUT_DIR").expect("OUT_DIR not set");
    let mut generated_rs = String::from("// Auto-generated by xde-shaders/build.rs via Naga 30\n\n");

    for spec in SHADERS {
        println!("cargo:rerun-if-changed={}", spec.file);
        let wgsl_src = fs::read_to_string(spec.file)
            .unwrap_or_else(|e| panic!("failed to read {}: {}", spec.file, e));

        // 1. Parse WGSL
        let module = wgsl::parse_str(&wgsl_src).unwrap_or_else(|e| {
            panic!("WGSL parse failed in {}:\n{}", spec.file, e.emit_to_string(&wgsl_src))
        });

        // 2. Statically validate WGSL module
        let mut validator = Validator::new(ValidationFlags::all(), Capabilities::all());
        let info = validator
            .validate(&module)
            .unwrap_or_else(|e| panic!("WGSL validation failed in {}: {:?}", spec.file, e));

        // 3. Emit validated SPIR-V (Vulkan/wgpu readiness)
        let spv_words = spv::write_vec(&module, &info, &spv::Options::default(), None)
            .unwrap_or_else(|e| panic!("SPIR-V codegen failed in {}: {:?}", spec.file, e));
        let spv_bytes: Vec<u8> = spv_words.iter().flat_map(|w| w.to_le_bytes()).collect();
        let spv_path = Path::new(&out_dir).join(format!("{}.spv", spec.name.to_lowercase()));
        fs::write(&spv_path, &spv_bytes).expect("failed to write .spv");

        // 4. Emit validated GLSL ES 3.00 via Naga
        let mut raw_glsl = String::new();
        let glsl_opts = glsl::Options {
            version: glsl::Version::Embedded {
                version: 300,
                is_webgl: false,
            },
            writer_flags: glsl::WriterFlags::empty(),
            binding_map: Default::default(),
            zero_initialize_workgroup_memory: false,
        };
        let pipeline_opts = glsl::PipelineOptions {
            shader_stage: naga::ShaderStage::Fragment,
            entry_point: "fs_main".to_string(),
            multiview: None,
        };
        let mut writer = glsl::Writer::new(
            &mut raw_glsl,
            &module,
            &info,
            &glsl_opts,
            &pipeline_opts,
            Default::default(),
        )
        .unwrap_or_else(|e| panic!("GLSL writer init failed in {}: {:?}", spec.file, e));
        writer
            .write()
            .unwrap_or_else(|e| panic!("GLSL write failed in {}: {:?}", spec.file, e));

        let (cogl_decls, cogl_body) = adapt_glsl_for_cogl(&raw_glsl, spec.second_sampler);

        generated_rs.push_str(&format!(
            "pub const {}_GLSL_RAW: &str = {:?};\n",
            spec.name, raw_glsl
        ));
        generated_rs.push_str(&format!(
            "pub const {}_COGL_DECLS: &str = {:?};\n",
            spec.name, cogl_decls
        ));
        generated_rs.push_str(&format!(
            "pub const {}_COGL_BODY: &str = {:?};\n",
            spec.name, cogl_body
        ));
        generated_rs.push_str(&format!(
            "pub const {}_SPV_WORDS: usize = {};\n\n",
            spec.name,
            spv_words.len()
        ));
    }

    let gen_path = Path::new(&out_dir).join("shaders_gen.rs");
    fs::write(gen_path, generated_rs).expect("failed to write shaders_gen.rs");
}
