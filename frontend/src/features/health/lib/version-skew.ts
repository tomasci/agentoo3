import { compareVersions, parseVersion } from '@/shared/lib/version'

/**
 * Whether this tab's own bundle is *behind* the backend it is polling — the
 * one direction in which reloading is the correct thing for a person to do,
 * and the direction the incident this exists to prevent a repeat of actually
 * failed in (see version-skew-alert.tsx for the why).
 *
 * Compares numerically, one part at a time, not as strings and not as a bare
 * `!==`: during a deploy the frontend's static assets can land before the
 * backend restarts, so the tab is briefly *ahead* of the server it is
 * talking to. That direction must stay silent — it clears itself within one
 * poll of the backend catching up, and there is no message that would be
 * true to show in the meantime, let alone one reloading could act on.
 *
 * Gated on `isProd`: a dev tree sitting between commits legitimately
 * disagrees with a backend restarted on a newer one, constantly and for no
 * reason a person needs to act on — a warning that is wrong most of the time
 * in dev trains everyone to ignore it before it ever matters in prod.
 *
 * Equal versions, a `backendVersion` of `undefined` (useHealth()'s poll
 * hasn't answered yet, or is down), and a version on either side that does
 * not parse as `major.minor.build` all read as "no skew" — there is nothing,
 * or nothing trustworthy, to compare against.
 */
export function isVersionSkewed(
  buildVersion: string,
  backendVersion: string | undefined,
  isProd: boolean,
): boolean {
  if (!isProd) return false
  const build = parseVersion(buildVersion)
  const backend = parseVersion(backendVersion)
  if (!build || !backend) return false
  return compareVersions(build, backend) < 0
}
