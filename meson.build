project('xde', 'c',
  version: '1.0.0',
  meson_version: '>= 1.2.0',
  default_options: [
    'c_std=gnu11',
    'optimization=3',
    'warning_level=2',
  ],
)

gnome = import('gnome')
cc = meson.get_compiler('c')

mutter_clutter_dep = dependency('mutter-clutter-18')
mutter_cogl_dep = dependency('mutter-cogl-18')
glib_dep = dependency('glib-2.0')
gobject_dep = dependency('gobject-2.0')
m_dep = cc.find_library('m', required: false)

rust_lib_path = meson.project_source_root() / 'target/release/libxde_core_native.a'
rust_link_args = [
  rust_lib_path,
  '-lpthread',
  '-ldl',
  '-lm',
]

xde_libdir = get_option('prefix') / 'lib/xde'
xde_girdir = xde_libdir / 'girepository-1.0'

bridge_sources = files(
  'bridge/xde-backdrop-capture.c',
  'bridge/xde-glass-effect.c',
  'bridge/xde-spotlight-effect.c',
  'bridge/xde-rounded-effect.c',
  'bridge/xde-shadow-effect.c',
  'bridge/xde-magic-lamp-effect.c',
  'bridge/xde-spring.c',
  'bridge/xde-luma.c',
)

bridge_headers = files(
  'bridge/xde-backdrop-capture.h',
  'bridge/xde-glass-effect.h',
  'bridge/xde-spotlight-effect.h',
  'bridge/xde-rounded-effect.h',
  'bridge/xde-shadow-effect.h',
  'bridge/xde-magic-lamp-effect.h',
  'bridge/xde-spring.h',
  'bridge/xde-luma.h',
)

libxde = shared_library('xde',
  bridge_sources,
  dependencies: [mutter_clutter_dep, mutter_cogl_dep, glib_dep, gobject_dep, m_dep],
  link_args: rust_link_args,
  link_depends: rust_lib_path,
  install: true,
  install_dir: xde_libdir,
  install_rpath: '/usr/lib/x86_64-linux-gnu/mutter-18:' + xde_libdir,
)

mutter_girdir = mutter_clutter_dep.get_variable(pkgconfig: 'libdir') / 'mutter-18'
mutter_gir_dep = declare_dependency(variables: {'girdir': mutter_girdir})

xde_gir = gnome.generate_gir(libxde,
  sources: bridge_sources + bridge_headers,
  nsversion: '1.0',
  namespace: 'Xde',
  symbol_prefix: 'xde',
  identifier_prefix: 'Xde',
  includes: ['Clutter-18', 'Cogl-18', 'GObject-2.0', 'GLib-2.0'],
  dependencies: [mutter_gir_dep],
  extra_args: [
    '--add-include-path=' + mutter_girdir,
    '--add-include-path=/usr/share/gir-1.0',
  ],
  install: true,
  install_dir_gir: get_option('datadir') / 'gir-1.0',
  install_dir_typelib: xde_girdir,
)
