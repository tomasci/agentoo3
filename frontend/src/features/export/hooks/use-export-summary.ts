import { useQuery } from '@tanstack/react-query'
import { getApiExportSummaryQueryOptions } from '@/shared/api/generated/hooks/useGetApiExportSummary'

/**
 * Per-project counts for the export dialog. Only fetched while the dialog is
 * open, and fresh each time it opens (`staleTime: 0`): the numbers are there
 * to decide what to leave out, so a figure from an hour ago is worse than a
 * moment's wait.
 */
export function useExportSummary(enabled: boolean) {
  return useQuery({ ...getApiExportSummaryQueryOptions(), enabled, staleTime: 0 })
}
