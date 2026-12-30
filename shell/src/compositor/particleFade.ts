import Cogl from 'gi://Cogl';
import GObject from 'gi://GObject';
import Shell from 'gi://Shell';
import { isActorAlive } from '../core/actorSafe.js';

// Fixed grain in local coordinates prevents temporal sparkle on direction changes.
const ParticleMask = GObject.registerClass(class ParticleMask extends Shell.GLSLEffect {
    vfunc_build_pipeline(): void {
        this.add_glsl_snippet(Cogl.SnippetHook.FRAGMENT, 'uniform vec3 xde_reveal;', `
            vec2 uv = cogl_tex_coord0_in.xy;
            vec2 cell = floor(uv * xde_reveal.xy * 0.68);
            vec3 hash = fract(vec3(cell.xyx) * vec3(.1031,.1030,.0973));
            hash += dot(hash, hash.yzx + 33.33);
            float grain = fract((hash.x + hash.y) * hash.z);
            float order = 0.48 * uv.y + 0.18 * (1.0 - uv.x) + 0.34 * grain;
            float mask = smoothstep(order - 0.19, order + 0.19, xde_reveal.z * 1.38 - 0.19);
            cogl_color_out *= mix(0.28, 1.0, mask);
        `, false);
    }
});

export function particleFade(actor: any, progress: number): void {
    if (!isActorAlive(actor)) return;
    const name = 'xde-particle-fade';
    let fx = actor.get_effect(name);
    if (progress <= 0 || progress >= 1) {
        if (fx) actor.remove_effect(fx);
        return;
    }
    if (!fx) {
        fx = new ParticleMask();
        actor.add_effect_with_name(name, fx);
    }
    fx.set_uniform_float(fx.get_uniform_location('xde_reveal'), 3,
        [Math.max(1, actor.width), Math.max(1, actor.height), progress]);
    fx.queue_repaint();
}
