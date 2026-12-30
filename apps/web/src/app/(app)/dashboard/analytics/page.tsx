'use client';

import React from 'react';
import {
  ActivityHeatmap,
  SankeyFlowDiagram,
  SummaryStats,
  VolumeChart,
  type PathPaymentFlow,
} from '@/components/dashboard';
import { CurrencyPreferenceProvider } from '@/components/dashboard/CurrencyPreference';
import { useDashboardData } from '@/hooks/useDashboardData';

// Multi-hop path payment routes. The ingestion worker does not yet record
// path_payment_* offer chains, so this stays empty until a path-flows feed
// is available; the Sankey card renders its own empty state meanwhile.
const PATH_PAYMENT_FLOWS: PathPaymentFlow[] = [];

export default function AnalyticsPage() {
  const {
    wallets,
    payments,
    totalPaymentsCount,
    totalVolumeXLM,
  } = useDashboardData();

  return (
    <CurrencyPreferenceProvider>
      <div className="min-w-0 space-y-8">
        <SummaryStats
          totalPaymentsCount={totalPaymentsCount}
          totalVolumeXLM={totalVolumeXLM}
          activeWalletsCount={wallets.length}
        />
        <VolumeChart payments={payments} totalVolumeXLM={totalVolumeXLM} />
        <ActivityHeatmap payments={payments} />
        <SankeyFlowDiagram flows={PATH_PAYMENT_FLOWS} />
      </div>
    </CurrencyPreferenceProvider>
  );
}
