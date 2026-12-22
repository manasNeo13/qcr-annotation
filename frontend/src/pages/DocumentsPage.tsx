import { useNavigate } from 'react-router-dom';
import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
import { Box, Paper } from '@mui/material';
import { api } from '../api';
import DocumentTable from '../components/DocumentTable';
import EmptyActions from '../components/EmptyActions';
import ListToolbar from '../components/ListToolbar';
import PageBreadcrumbs, { type Crumb } from '../components/PageBreadcrumbs';
import { carryParams, listPos, useListState } from '../hooks/useListState';
import { useLive, type LiveEvent } from '../live/LiveContext';
import LivePill from '../live/LivePill';
import { refreshLists } from '../live/refresh';

/** Fixed page size. */
const PAGE_SIZE = 15;

export default function DocumentsPage() {
  const navigate = useNavigate();
  const state = useListState();
  const { params, page, needDefaultDate, update } = state;
  // Edit-stats drill-down lives on the Stats page now → ignore stale ?changed/editor here.
  const filter = { ...state.filter, changed: undefined, editor: undefined };
  const query = { page, pageSize: PAGE_SIZE, ...filter };

  const { data, isLoading, isFetching, isError, error, refetch } = useQuery({
    queryKey: ['documents', 'list', query],
    queryFn: () => api.listDocuments(query),
    placeholderData: keepPreviousData,
    enabled: !needDefaultDate,
  });
  // Fast list comes without tab counts → fetched separately (cached on the server), table shows first.
  const countFilter = { ...filter, status: undefined };
  const needCounts = !!data && data.counts === null;
  const { data: counts } = useQuery({
    queryKey: ['documents', 'counts', countFilter],
    queryFn: () => api.getCounts(countFilter),
    placeholderData: keepPreviousData,
    enabled: !needDefaultDate && needCounts,
  });

  // Carry list filter so detail page can do prev/next + return to same list.
  const open = (id: string) => {
    const qs = carryParams(params, ['changed', 'editor', 'day']);
    if (page > 1) qs.set('page', String(page));
    navigate(`/documents/${encodeURIComponent(id)}?${qs}`, { state: { pos: listPos(data?.items, data?.total, id, page, PAGE_SIZE) } });
  };

  const crumbs: Crumb[] = [{ label: 'Annotation Table' }];

  // Live: new captures → reload current page by itself, new rows glow.
  const qc = useQueryClient();
  const live = useLive();
  const onLiveRefresh = (events: LiveEvent[]) => {
    refreshLists(qc);
    live.flash(events.map((e) => e.key ?? e.env));
  };

  return (
    <Box className="nq-fade-up">
      <Box sx={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 1 }}>
        <PageBreadcrumbs items={crumbs} />
        <LivePill view={filter} onRefresh={onLiveRefresh} />
      </Box>

      <Paper sx={{ overflow: 'hidden' }}>
        <ListToolbar
          state={state}
          counts={data?.counts ?? (needCounts ? counts : undefined)}
          searchPlaceholder="Search EAN, batch no., capture ID…"
          showScope
          showGrnFilter
        />
        <DocumentTable
          data={data}
          isLoading={isLoading}
          isFetching={isFetching}
          isError={isError}
          error={error}
          refetch={refetch}
          page={page}
          pageSize={PAGE_SIZE}
          onPage={(p) => update({ page: p })}
          onOpen={open}
          emptyActions={<EmptyActions state={state} />}
          highlight={live.highlight}
        />
      </Paper>
    </Box>
  );
}
