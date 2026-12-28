#pragma once

#include <glib.h>

G_BEGIN_DECLS

float xde_spring_eval (int preset, float t_ms, float initial_velocity);
float xde_spring_duration_ms (int preset);

G_END_DECLS
