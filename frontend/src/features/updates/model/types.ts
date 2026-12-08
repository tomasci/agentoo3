import type { GetApiUpdatesRunStatus200 } from '@/shared/api/generated/types/GetApiUpdatesRun'

// Everything here is read off the generated response type rather than written
// out again, so a field the backend adds or renames is a type error in this
// feature instead of a silent gap (backend/src/features/update-run/schema.ts is
// the one definition both sides share). Whether a newer release exists is not
// part of it: that is GET /updates (`useUpdateStatus`), a separate answer from
// a separate feature.
export type UpdateRunState = GetApiUpdatesRunStatus200
export type UpdateRun = NonNullable<UpdateRunState['run']>
