import type { GetApiSystemUpdateStatus200 } from '@/shared/api/generated/types/GetApiSystemUpdate'

// Everything here is read off the generated response type rather than written
// out again, so a field the backend adds or renames is a type error in this
// feature instead of a silent gap (backend/src/features/updates/schema.ts is
// the one definition both sides share).
export type UpdateState = GetApiSystemUpdateStatus200
export type UpdateCheckResult = NonNullable<UpdateState['check']>
export type UpdateRun = NonNullable<UpdateState['run']>
export type UpdateSource = NonNullable<UpdateState['source']>
export type UpdateCheckState = UpdateCheckResult['state']
export type UpdateRunState = UpdateRun['state']
