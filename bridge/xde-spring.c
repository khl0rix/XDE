#include "xde-spring.h"
#include "xde-rust-ffi.h"

/**
 * xde_spring_eval:
 * @preset: Spring preset ID (0..8)
 * @t_ms: Elapsed time in milliseconds
 * @initial_velocity: Optional initial velocity in normalized units/sec
 *
 * Returns: Analytical damped spring displacement from 0.0 to 1.0.
 */
float
xde_spring_eval (int preset, float t_ms, float initial_velocity)
{
    int p = CLAMP (preset, 0, 8);
    return xde_spring_sample ((XdeSpringPreset) p, t_ms, initial_velocity);
}

/**
 * xde_spring_duration_ms:
 * @preset: Spring preset ID (0..8)
 *
 * Returns: Recommended timeline duration in milliseconds for the spring preset.
 */
float
xde_spring_duration_ms (int preset)
{
    int p = CLAMP (preset, 0, 8);
    return xde_spring_settling_ms ((XdeSpringPreset) p);
}
