import React, { useState, useEffect, useMemo, useCallback } from 'react';
import {
  TrendingUp,
  IndianRupee,
  FileText,
  Package,
  Users,
  AlertTriangle,
  Wallet,
  Calculator,
  RefreshCw,
  Award,
  ArrowDownRight,
  RotateCcw,
  ExternalLink,
} from 'lucide-react';
import type { User, WholesaleSalesAnalysisData } from '../../api';
import { fetchWholesaleSalesAnalysis } from '../../api';

export interface WholesaleSalesAnalysisViewProps {
  user: User;
  selectedBranch?: string;
  showToast: (msg: string, type?: 'success' | 'error' | 'warning' | 'info') => void;
  onNavigateToInvoices?: () => void;
}

type PeriodPreset =
  | 'today'
  | 'yesterday'
  | 'last_7_days'
  | 'last_30_days'
  | 'this_month'
  | 'previous_month'
  | 'this_year'
  | 'all_time'
  | 'custom';

type ReportSectionTab =
  | 'all'
  | 'overview'
  | 'profit'
  | 'products'
  | 'returns';

function getKolkataYMD(date: Date = new Date()): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  const y = parts.find((p) => p.type === 'year')?.value || '2026';
  const m = parts.find((p) => p.type === 'month')?.value || '01';
  const d = parts.find((p) => p.type === 'day')?.value || '01';
  return `${y}-${m}-${d}`;
}

function addDaysYMD(ymd: string, delta: number): string {
  const dt = new Date(ymd + 'T12:00:00Z');
  dt.setUTCDate(dt.getUTCDate() + delta);
  return dt.toISOString().slice(0, 10);
}

function getPeriodDates(preset: PeriodPreset): { from?: string; to?: string; allTime?: boolean } {
  const today = getKolkataYMD();
  if (preset === 'all_time') return { allTime: true };
  if (preset === 'today') return { from: today, to: today };
  if (preset === 'yesterday') {
    const y = addDaysYMD(today, -1);
    return { from: y, to: y };
  }
  if (preset === 'last_7_days') return { from: addDaysYMD(today, -6), to: today };
  if (preset === 'last_30_days') return { from: addDaysYMD(today, -29), to: today };
  if (preset === 'this_month') return { from: `${today.slice(0, 7)}-01`, to: today };
  if (preset === 'previous_month') {
    const firstThisMonth = new Date(`${today.slice(0, 7)}-01T12:00:00Z`);
    const lastPrevMonth = new Date(firstThisMonth.getTime() - 86400_000);
    const prevYM = lastPrevMonth.toISOString().slice(0, 7);
    return { from: `${prevYM}-01`, to: lastPrevMonth.toISOString().slice(0, 10) };
  }
  if (preset === 'this_year') return { from: `${today.slice(0, 4)}-01-01`, to: today };
  return { allTime: true };
}

function formatINR(minor: number = 0, decimals = true): string {
  const val = Number(minor || 0) / 100;
  return '₹' + val.toLocaleString('en-IN', {
    minimumFractionDigits: decimals ? 2 : 0,
    maximumFractionDigits: decimals ? 2 : 0,
  });
}

export const WholesaleSalesAnalysisView: React.FC<WholesaleSalesAnalysisViewProps> = ({
  selectedBranch,
  showToast,
  onNavigateToInvoices,
}) => {
  const [preset, setPreset] = useState<PeriodPreset>('all_time');
  const [customFrom, setCustomFrom] = useState<string>(() => addDaysYMD(getKolkataYMD(), -29));
  const [customTo, setCustomTo] = useState<string>(() => getKolkataYMD());
  const [activeReportTab, setActiveReportTab] = useState<ReportSectionTab>('all');
  const [productViewMode, setProductViewMode] = useState<'best' | 'lowest' | 'all'>('best');
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null);

  const [loading, setLoading] = useState(true);
  const [data, setData] = useState<WholesaleSalesAnalysisData | null>(null);

  const loadAnalytics = useCallback(async () => {
    setLoading(true);
    try {
      const range =
        preset === 'custom'
          ? { from: customFrom, to: customTo, allTime: false }
          : getPeriodDates(preset);
      const res = await fetchWholesaleSalesAnalysis({
        ...range,
        preset,
      });
      setData(res);
    } catch (err: any) {
      showToast(err?.message || 'Failed to load wholesale sales analysis', 'error');
    } finally {
      setLoading(false);
    }
  }, [preset, customFrom, customTo, selectedBranch, showToast]);

  useEffect(() => {
    loadAnalytics();
  }, [loadAnalytics]);

  const maxTrendVal = useMemo(() => {
    const pts = data?.salesTrend || [];
    let max = 0;
    for (const p of pts) {
      if (p.salesMinor > max) max = p.salesMinor;
    }
    return max > 0 ? max : 10000;
  }, [data?.salesTrend]);

  const visibleProducts = useMemo(() => {
    if (!data?.productPerformance) return [];
    if (productViewMode === 'best') return data.productPerformance.bestSelling;
    if (productViewMode === 'lowest') return data.productPerformance.lowestSelling;
    return data.productPerformance.allProducts;
  }, [data?.productPerformance, productViewMode]);

  const showSection = (id: ReportSectionTab) => activeReportTab === 'all' || activeReportTab === id;

  const summary = data?.summary;
  const profit = data?.profitAnalysis;
  const pay = data?.paymentAnalysis;
  const returns = data?.returnsAndCancellations;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '1.25rem', paddingBottom: '3rem' }}>
      {/* PERIOD FILTER BAR */}
      <div className="card" style={{ padding: '1rem 1.25rem', borderRadius: '14px', border: '1px solid #e2e8f0', background: '#fff', display: 'flex', flexDirection: 'column', gap: '0.85rem' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.75rem' }}>
          <div style={{ display: 'flex', gap: '0.4rem', flexWrap: 'wrap' }}>
            {(
              [
                { id: 'all_time', label: 'All Time' },
                { id: 'today', label: 'Today' },
                { id: 'yesterday', label: 'Yesterday' },
                { id: 'last_7_days', label: 'Last 7 Days' },
                { id: 'last_30_days', label: 'Last 30 Days' },
                { id: 'this_month', label: 'This Month' },
                { id: 'previous_month', label: 'Previous Month' },
                { id: 'this_year', label: 'This Year' },
                { id: 'custom', label: 'Custom Range' },
              ] as const
            ).map((opt) => {
              const active = preset === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => setPreset(opt.id)}
                  style={{
                    padding: '0.42rem 0.85rem',
                    borderRadius: '999px',
                    fontSize: '0.78rem',
                    fontWeight: 700,
                    cursor: 'pointer',
                    border: active ? '1.5px solid #3B1E36' : '1px solid #cbd5e1',
                    background: active ? '#3B1E36' : '#f8fafc',
                    color: active ? '#fff' : '#475569',
                  }}
                >
                  {opt.label}
                </button>
              );
            })}
          </div>

          <div style={{ display: 'flex', gap: '0.5rem', alignItems: 'center' }}>
            {onNavigateToInvoices && (
              <button
                type="button"
                className="btn btn-secondary"
                onClick={onNavigateToInvoices}
                style={{ padding: '0.42rem 0.85rem', fontSize: '0.78rem', display: 'inline-flex', alignItems: 'center', gap: '5px' }}
              >
                <ExternalLink size={14} /> View WH Invoices
              </button>
            )}
            <button
              type="button"
              className="btn btn-primary"
              onClick={loadAnalytics}
              disabled={loading}
              style={{ padding: '0.42rem 0.85rem', fontSize: '0.78rem', display: 'inline-flex', alignItems: 'center', gap: '5px', background: '#3B1E36', borderColor: '#3B1E36' }}
            >
              <RefreshCw size={14} className={loading ? 'spin' : ''} /> Refresh
            </button>
          </div>
        </div>

        {preset === 'custom' && (
          <div style={{ display: 'flex', gap: '0.85rem', alignItems: 'center', flexWrap: 'wrap', padding: '0.65rem 0.9rem', borderRadius: '10px', background: '#faf7fa', border: '1px solid #eadfeb' }}>
            <label style={{ fontSize: '0.78rem', fontWeight: 700, color: '#475569' }}>
              From:{' '}
              <input
                type="date"
                className="form-input"
                value={customFrom}
                onChange={(e) => setCustomFrom(e.target.value)}
                style={{ display: 'inline-block', width: 'auto', marginLeft: '6px', padding: '0.35rem 0.55rem' }}
              />
            </label>
            <label style={{ fontSize: '0.78rem', fontWeight: 700, color: '#475569' }}>
              To:{' '}
              <input
                type="date"
                className="form-input"
                value={customTo}
                onChange={(e) => setCustomTo(e.target.value)}
                style={{ display: 'inline-block', width: 'auto', marginLeft: '6px', padding: '0.35rem 0.55rem' }}
              />
            </label>
          </div>
        )}

        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.65rem', paddingTop: '0.25rem', borderTop: '1px solid #f1f5f9' }}>
          <div style={{ fontSize: '0.78rem', color: '#64748b' }}>
            Reporting Window:{' '}
            <strong style={{ color: '#0f172a' }}>
              {data?.period?.isAllTime ? 'All Historical Wholesale Records' : `${data?.period?.from || ''} to ${data?.period?.to || ''}`}
            </strong>
          </div>

          <div style={{ display: 'flex', gap: '0.35rem', flexWrap: 'wrap' }}>
            {(
              [
                { id: 'all', label: 'All Reports' },
                { id: 'overview', label: 'Sales Overview' },
                { id: 'profit', label: 'Profit Analysis' },
                { id: 'products', label: 'Products' },
                { id: 'returns', label: 'Returns & Voids' },
              ] as const
            ).map((t) => (
              <button
                key={t.id}
                type="button"
                onClick={() => setActiveReportTab(t.id)}
                style={{
                  padding: '0.3rem 0.7rem',
                  borderRadius: '7px',
                  fontSize: '0.74rem',
                  fontWeight: 700,
                  cursor: 'pointer',
                  border: activeReportTab === t.id ? '1px solid #4f46e5' : '1px solid #e2e8f0',
                  background: activeReportTab === t.id ? '#eef2ff' : '#fff',
                  color: activeReportTab === t.id ? '#3730a3' : '#64748b',
                }}
              >
                {t.label}
              </button>
            ))}
          </div>
        </div>
      </div>

      {/* A. 8 REQUIRED SUMMARY CARDS */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '0.85rem' }}>
        {/* 1. Total Wholesale Sales */}
        <SummaryCard
          label="Total Wholesale Sales"
          value={formatINR(summary?.totalSalesMinor ?? 0)}
          sub={
            summary?.salesGrowthPct !== null && summary?.salesGrowthPct !== undefined
              ? `${summary.salesGrowthPct >= 0 ? '▲' : '▼'} ${Math.abs(summary.salesGrowthPct).toFixed(1)}% vs prior period`
              : `Gross: ${formatINR(summary?.grossSalesMinor ?? 0)}`
          }
          highlight
          icon={<TrendingUp size={18} color="#fff" />}
        />

        {/* 2. Total Wholesale Profit */}
        <SummaryCard
          label="Total Wholesale Profit"
          value={formatINR(summary?.totalProfitMinor ?? 0)}
          sub={`Net Margin: ${(profit?.marginPct ?? 0).toFixed(1)}%`}
          valueColor="#059669"
          iconBg="#dcfce7"
          icon={<IndianRupee size={18} color="#059669" />}
        />

        {/* 3. Total Wholesale Invoices */}
        <SummaryCard
          label="Total Wholesale Invoices"
          value={String(summary?.totalInvoicesCount ?? 0)}
          sub={`${returns?.returnsCount ?? 0} returns · ${returns?.voidedCount ?? 0} voided`}
          iconBg="#eef2ff"
          icon={<FileText size={18} color="#4f46e5" />}
        />

        {/* 4. Total Products Sold */}
        <SummaryCard
          label="Total Products Sold"
          value={`${summary?.totalProductsSold ?? 0} units`}
          sub={`${summary?.distinctProductsCount ?? 0} distinct SKUs sold`}
          iconBg="#fef3c7"
          icon={<Package size={18} color="#d97706" />}
        />

        {/* 5. Total Wholesale Customers */}
        <SummaryCard
          label="Total Wholesale Customers"
          value={String(summary?.totalWholesaleCustomers ?? 0)}
          sub={`${summary?.transactingCustomersCount ?? 0} ordered in selected period`}
          iconBg="#f3e8ff"
          icon={<Users size={18} color="#7e22ce" />}
        />

        {/* 6. Total Outstanding Amount */}
        <SummaryCard
          label="Total Outstanding Amount"
          value={formatINR(summary?.totalOutstandingMinor ?? 0)}
          sub="B2B credit receivables due"
          valueColor={(summary?.totalOutstandingMinor ?? 0) > 0 ? '#dc2626' : '#0f172a'}
          iconBg="#fee2e2"
          icon={<AlertTriangle size={18} color="#dc2626" />}
        />

        {/* 7. Total Amount Collected */}
        <SummaryCard
          label="Total Amount Collected"
          value={formatINR(summary?.totalCollectedMinor ?? 0)}
          sub={`Initial: ${formatINR(pay?.initialCollectionsMinor ?? 0, false)} · Settled: ${formatINR(pay?.subsequentCollectionsMinor ?? 0, false)}`}
          valueColor="#0284c7"
          iconBg="#e0f2fe"
          icon={<Wallet size={18} color="#0284c7" />}
        />

        {/* 8. Average Wholesale Order Value */}
        <SummaryCard
          label="Average Wholesale Order Value"
          value={formatINR(summary?.avgOrderValueMinor ?? 0)}
          sub="Average net value per WH invoice"
          iconBg="#f1f5f9"
          icon={<Calculator size={18} color="#475569" />}
        />
      </div>

      {/* C.1 SALES OVERVIEW & TREND CHART */}
      {showSection('overview') && (
        <div className="card" style={{ padding: '1.25rem', borderRadius: '14px', border: '1px solid #e2e8f0', background: '#fff' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.75rem', marginBottom: '1rem' }}>
            <div>
              <h3 style={{ margin: 0, fontSize: '1.05rem', fontWeight: 800, color: '#1F1620' }}>
                1. Wholesale Sales Overview &amp; Trend
              </h3>
              <div style={{ fontSize: '0.78rem', color: '#64748b' }}>
                Date-wise wholesale invoice volume, revenue &amp; profit trajectory
              </div>
            </div>
            {summary?.salesGrowthPct !== null && summary?.salesGrowthPct !== undefined && (
              <span
                style={{
                  padding: '0.35rem 0.8rem',
                  borderRadius: '999px',
                  fontSize: '0.78rem',
                  fontWeight: 800,
                  background: summary.salesGrowthPct >= 0 ? '#dcfce7' : '#fee2e2',
                  color: summary.salesGrowthPct >= 0 ? '#166534' : '#991b1b',
                }}
              >
                Sales Growth: {summary.salesGrowthPct >= 0 ? '+' : ''}
                {summary.salesGrowthPct.toFixed(1)}%
              </span>
            )}
          </div>

          {(data?.salesTrend?.length || 0) === 0 ? (
            <div style={{ padding: '2rem', textAlign: 'center', color: '#94a3b8', background: '#f8fafc', borderRadius: '10px' }}>
              No wholesale sales activity in this period.
            </div>
          ) : (
            <>
              {/* Bar Trend Chart */}
              <div style={{ position: 'relative', height: '210px', display: 'flex', alignItems: 'flex-end', gap: '4px', padding: '1.25rem 0.5rem 0.25rem', borderBottom: '1.5px solid #e2e8f0', overflowX: 'auto' }}>
                {data!.salesTrend.map((pt, idx) => {
                  const pctH = Math.max(4, Math.round((pt.salesMinor / maxTrendVal) * 165));
                  const profitPctH = Math.max(0, Math.round((Math.max(0, pt.profitMinor) / maxTrendVal) * 165));
                  const isHovered = hoveredIdx === idx;
                  return (
                    <div
                      key={pt.date}
                      onMouseEnter={() => setHoveredIdx(idx)}
                      onMouseLeave={() => setHoveredIdx(null)}
                      style={{
                        flex: '1 0 22px',
                        minWidth: '22px',
                        maxWidth: '48px',
                        display: 'flex',
                        flexDirection: 'column',
                        alignItems: 'center',
                        position: 'relative',
                        cursor: 'pointer',
                      }}
                    >
                      {isHovered && (
                        <div
                          style={{
                            position: 'absolute',
                            bottom: `${pctH + 24}px`,
                            zIndex: 20,
                            background: '#1e1b2e',
                            color: '#fff',
                            padding: '0.45rem 0.65rem',
                            borderRadius: '8px',
                            fontSize: '0.72rem',
                            whiteSpace: 'nowrap',
                            boxShadow: '0 6px 18px rgba(0,0,0,0.2)',
                            pointerEvents: 'none',
                          }}
                        >
                          <div style={{ fontWeight: 800 }}>{pt.date} ({pt.invoicesCount} bills)</div>
                          <div>Sales: {formatINR(pt.salesMinor)}</div>
                          <div style={{ color: '#86efac' }}>Profit: {formatINR(pt.profitMinor)}</div>
                        </div>
                      )}
                      <div style={{ display: 'flex', alignItems: 'flex-end', gap: '2px', height: '170px' }}>
                        <div
                          style={{
                            width: '12px',
                            height: `${pt.salesMinor > 0 ? pctH : 2}px`,
                            background: pt.salesMinor > 0 ? (isHovered ? '#3B1E36' : '#6D3B68') : '#e2e8f0',
                            borderRadius: '4px 4px 0 0',
                            transition: 'height 0.2s',
                          }}
                        />
                        {pt.profitMinor > 0 && (
                          <div
                            style={{
                              width: '7px',
                              height: `${profitPctH}px`,
                              background: '#10b981',
                              borderRadius: '3px 3px 0 0',
                            }}
                          />
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>

              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: '0.5rem', fontSize: '0.74rem', color: '#64748b', flexWrap: 'wrap', gap: '0.5rem' }}>
                <div style={{ display: 'flex', gap: '1rem' }}>
                  <span><span style={{ display: 'inline-block', width: '10px', height: '10px', background: '#6D3B68', borderRadius: '2px', marginRight: '5px' }} />Wholesale Revenue</span>
                  <span><span style={{ display: 'inline-block', width: '10px', height: '10px', background: '#10b981', borderRadius: '2px', marginRight: '5px' }} />Wholesale Profit</span>
                </div>
                <div>
                  {data!.salesTrend[0]?.label} – {data!.salesTrend[data!.salesTrend.length - 1]?.label}
                </div>
              </div>

              {/* Date-wise Summary Table */}
              <div style={{ marginTop: '1rem', overflowX: 'auto', maxHeight: '260px' }}>
                <table className="table" style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.8rem' }}>
                  <thead>
                    <tr style={{ background: '#f8fafc', borderBottom: '1px solid #e2e8f0', textAlign: 'left', fontSize: '0.72rem', color: '#64748b' }}>
                      <th style={{ padding: '0.55rem' }}>Date</th>
                      <th style={{ padding: '0.55rem', textAlign: 'right' }}>Invoices</th>
                      <th style={{ padding: '0.55rem', textAlign: 'right' }}>Total Sales</th>
                      <th style={{ padding: '0.55rem', textAlign: 'right' }}>COGS</th>
                      <th style={{ padding: '0.55rem', textAlign: 'right' }}>Net Profit</th>
                    </tr>
                  </thead>
                  <tbody>
                    {[...data!.salesTrend]
                      .filter((r) => r.invoicesCount > 0 || r.salesMinor !== 0)
                      .reverse()
                      .slice(0, 30)
                      .map((r) => (
                        <tr key={r.date} style={{ borderBottom: '1px solid #f1f5f9' }}>
                          <td style={{ padding: '0.5rem 0.55rem', fontWeight: 600 }}>{r.date} ({r.label})</td>
                          <td className="mono" style={{ padding: '0.5rem 0.55rem', textAlign: 'right' }}>{r.invoicesCount}</td>
                          <td className="mono" style={{ padding: '0.5rem 0.55rem', textAlign: 'right', fontWeight: 700 }}>{formatINR(r.salesMinor)}</td>
                          <td className="mono" style={{ padding: '0.5rem 0.55rem', textAlign: 'right', color: '#64748b' }}>{formatINR(r.cogsMinor)}</td>
                          <td className="mono" style={{ padding: '0.5rem 0.55rem', textAlign: 'right', fontWeight: 700, color: r.profitMinor >= 0 ? '#059669' : '#dc2626' }}>
                            {formatINR(r.profitMinor)}
                          </td>
                        </tr>
                      ))}
                  </tbody>
                </table>
              </div>
            </>
          )}
        </div>
      )}

      {/* C.2 PROFIT ANALYSIS */}
      {showSection('profit') && profit && (
        <div className="card" style={{ padding: '1.25rem', borderRadius: '14px', border: '1px solid #e2e8f0', background: '#fff' }}>
          <h3 style={{ margin: '0 0 0.2rem', fontSize: '1.05rem', fontWeight: 800, color: '#1F1620' }}>
            2. Wholesale Profit Analysis
          </h3>
          <div style={{ fontSize: '0.78rem', color: '#64748b', marginBottom: '1rem' }}>
            Computed from actual product cost snapshots vs wholesale invoice selling prices
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(185px, 1fr))', gap: '0.75rem' }}>
            <MetricBox label="Total Wholesale Revenue" value={formatINR(profit.grossRevenueMinor)} note={`Taxable: ${formatINR(profit.taxableRevenueMinor, false)} + GST: ${formatINR(profit.gstTotalMinor, false)}`} />
            <MetricBox label="Cost of Goods Sold (COGS)" value={formatINR(profit.cogsMinor)} note="Actual item cost snapshots" valueColor="#475569" />
            <MetricBox label="Gross Wholesale Profit" value={formatINR(profit.grossProfitMinor)} note="Before returns / adjustments" valueColor="#4f46e5" />
            <MetricBox label="Discounts Given" value={formatINR(profit.discountsMinor)} note="Line + bill discounts" valueColor="#d97706" />
            <MetricBox label="Returns & Adjustments" value={formatINR(profit.returnsAndAdjustmentsMinor)} note={`Returned bills: ${formatINR(profit.returnsMinor, false)}`} valueColor="#dc2626" />
            <MetricBox label="Net Wholesale Profit" value={formatINR(profit.netProfitMinor)} note={`Overall Margin: ${profit.marginPct.toFixed(1)}%`} valueColor="#059669" highlight />
          </div>
        </div>
      )}

      {/* C.3 PRODUCT PERFORMANCE */}
      {showSection('products') && (
        <div className="card" style={{ padding: '1.25rem', borderRadius: '14px', border: '1px solid #e2e8f0', background: '#fff' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.75rem', marginBottom: '0.9rem' }}>
            <div>
              <h3 style={{ margin: 0, fontSize: '1.05rem', fontWeight: 800, color: '#1F1620' }}>
                3. Wholesale Product Performance
              </h3>
              <div style={{ fontSize: '0.78rem', color: '#64748b' }}>
                Best-selling &amp; lowest-selling products, selling rate vs cost price, and margin per SKU
              </div>
            </div>

            <div style={{ display: 'flex', gap: '0.4rem' }}>
              {(
                [
                  { id: 'best', label: 'Best-Selling', icon: Award },
                  { id: 'lowest', label: 'Lowest-Selling', icon: ArrowDownRight },
                  { id: 'all', label: `All SKUs (${data?.productPerformance?.allProducts?.length || 0})`, icon: Package },
                ] as const
              ).map((t) => {
                const Icon = t.icon;
                const active = productViewMode === t.id;
                return (
                  <button
                    key={t.id}
                    type="button"
                    onClick={() => setProductViewMode(t.id)}
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: '4px',
                      padding: '0.38rem 0.75rem',
                      borderRadius: '8px',
                      fontSize: '0.76rem',
                      fontWeight: 700,
                      cursor: 'pointer',
                      border: active ? '1.5px solid #3B1E36' : '1px solid #cbd5e1',
                      background: active ? '#3B1E36' : '#f8fafc',
                      color: active ? '#fff' : '#475569',
                    }}
                  >
                    <Icon size={13} />
                    {t.label}
                  </button>
                );
              })}
            </div>
          </div>

          {visibleProducts.length === 0 ? (
            <div style={{ padding: '1.75rem', textAlign: 'center', color: '#94a3b8', background: '#f8fafc', borderRadius: '10px' }}>
              No wholesale products sold in this period.
            </div>
          ) : (
            <div style={{ overflowX: 'auto' }}>
              <table className="table" style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.8rem' }}>
                <thead>
                  <tr style={{ background: '#f8fafc', borderBottom: '1px solid #e2e8f0', textAlign: 'left', fontSize: '0.72rem', color: '#64748b' }}>
                    <th style={{ padding: '0.6rem 0.5rem' }}>Product Name</th>
                    <th style={{ padding: '0.6rem 0.5rem', textAlign: 'right' }}>Qty Sold</th>
                    <th style={{ padding: '0.6rem 0.5rem', textAlign: 'right' }}>Wholesale Price (Avg)</th>
                    <th style={{ padding: '0.6rem 0.5rem', textAlign: 'right' }}>Cost Price (Avg)</th>
                    <th style={{ padding: '0.6rem 0.5rem', textAlign: 'right' }}>Total Sales</th>
                    <th style={{ padding: '0.6rem 0.5rem', textAlign: 'right' }}>Profit</th>
                    <th style={{ padding: '0.6rem 0.5rem', textAlign: 'right' }}>Margin</th>
                  </tr>
                </thead>
                <tbody>
                  {visibleProducts.map((p, idx) => (
                    <tr key={`${p.itemId || p.name}-${idx}`} style={{ borderBottom: '1px solid #f1f5f9' }}>
                      <td style={{ padding: '0.55rem 0.5rem', fontWeight: 700 }}>
                        {p.name}
                        {p.hsn && <span className="mono" style={{ marginLeft: '6px', fontSize: '0.7rem', color: '#64748b', fontWeight: 500 }}>HSN {p.hsn}</span>}
                      </td>
                      <td className="mono" style={{ padding: '0.55rem 0.5rem', textAlign: 'right' }}>{p.qtySold} {p.unit}</td>
                      <td className="mono" style={{ padding: '0.55rem 0.5rem', textAlign: 'right' }}>{formatINR(p.avgSellingPriceMinor)}</td>
                      <td className="mono" style={{ padding: '0.55rem 0.5rem', textAlign: 'right', color: '#64748b' }}>{formatINR(p.avgCostMinor)}</td>
                      <td className="mono" style={{ padding: '0.55rem 0.5rem', textAlign: 'right', fontWeight: 700 }}>{formatINR(p.salesMinor)}</td>
                      <td className="mono" style={{ padding: '0.55rem 0.5rem', textAlign: 'right', fontWeight: 700, color: p.profitMinor >= 0 ? '#059669' : '#dc2626' }}>
                        {formatINR(p.profitMinor)}
                      </td>
                      <td className="mono" style={{ padding: '0.55rem 0.5rem', textAlign: 'right' }}>{p.marginPct.toFixed(1)}%</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* C.4 RETURNS & CANCELLATIONS */}
      {showSection('returns') && returns && (
        <div className="card" style={{ padding: '1.25rem', borderRadius: '14px', border: '1px solid #e2e8f0', background: '#fff', display: 'flex', flexDirection: 'column', gap: '1rem' }}>
          <div>
            <h3 style={{ margin: 0, fontSize: '1.05rem', fontWeight: 800, color: '#1F1620', display: 'flex', alignItems: 'center', gap: '6px' }}>
              <RotateCcw size={18} color="#dc2626" /> 4. Wholesale Returns &amp; Cancellations
            </h3>
            <div style={{ fontSize: '0.78rem', color: '#64748b' }}>
              Returned wholesale quantities, refund payouts, profit adjustments, and cancelled / voided WH invoices
            </div>
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(175px, 1fr))', gap: '0.75rem' }}>
            <MetricBox label="Wholesale Returns" value={`${returns.returnsCount} bills (${returns.returnedQty} qty)`} />
            <MetricBox label="Return Value" value={formatINR(returns.returnsMinor)} valueColor="#d97706" />
            <MetricBox label="Cash / Mode Refunds" value={formatINR(returns.totalRefundAmountMinor)} valueColor="#0284c7" />
            <MetricBox label="Profit Adjustments" value={`-${formatINR(returns.profitAdjustmentMinor)}`} valueColor="#dc2626" />
            <MetricBox label="Cancelled / Voided Invoices" value={`${returns.voidedCount} (${formatINR(returns.voidedTotalMinor, false)})`} valueColor="#991b1b" />
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(340px, 1fr))', gap: '1rem' }}>
            <div>
              <h4 style={{ margin: '0 0 0.5rem', fontSize: '0.86rem', fontWeight: 700, color: '#334155' }}>
                Wholesale Product Returns ({returns.returns.length})
              </h4>
              {returns.returns.length === 0 ? (
                <div style={{ padding: '1rem', textAlign: 'center', color: '#94a3b8', background: '#f8fafc', borderRadius: '8px', fontSize: '0.8rem' }}>
                  No wholesale returns recorded.
                </div>
              ) : (
                <div style={{ overflowX: 'auto' }}>
                  <table className="table" style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.78rem' }}>
                    <thead>
                      <tr style={{ background: '#f8fafc', borderBottom: '1px solid #e2e8f0', textAlign: 'left', fontSize: '0.7rem', color: '#64748b' }}>
                        <th style={{ padding: '0.45rem' }}>WCN #</th>
                        <th style={{ padding: '0.45rem' }}>Customer</th>
                        <th style={{ padding: '0.45rem', textAlign: 'right' }}>Qty</th>
                        <th style={{ padding: '0.45rem', textAlign: 'right' }}>Refund</th>
                        <th style={{ padding: '0.45rem', textAlign: 'right' }}>Profit Adj</th>
                      </tr>
                    </thead>
                    <tbody>
                      {returns.returns.map((r) => (
                        <tr key={r.id} style={{ borderBottom: '1px solid #f1f5f9' }}>
                          <td className="mono" style={{ padding: '0.45rem', fontWeight: 700 }}>
                            {r.number}
                            <div style={{ fontSize: '0.68rem', color: '#64748b' }}>{r.bdate}</div>
                          </td>
                          <td style={{ padding: '0.45rem' }}>
                            {r.customerName}
                            {r.reason && <div style={{ fontSize: '0.69rem', color: '#64748b' }}>{r.reason}</div>}
                          </td>
                          <td className="mono" style={{ padding: '0.45rem', textAlign: 'right' }}>{r.returnedQty}</td>
                          <td className="mono" style={{ padding: '0.45rem', textAlign: 'right' }}>{formatINR(r.refundAmountMinor)}</td>
                          <td className="mono" style={{ padding: '0.45rem', textAlign: 'right', color: '#dc2626', fontWeight: 700 }}>
                            -{formatINR(r.profitAdjustmentMinor)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>

            <div>
              <h4 style={{ margin: '0 0 0.5rem', fontSize: '0.86rem', fontWeight: 700, color: '#334155' }}>
                Cancelled &amp; Voided Invoices ({returns.voidedInvoices.length})
              </h4>
              {returns.voidedInvoices.length === 0 ? (
                <div style={{ padding: '1rem', textAlign: 'center', color: '#94a3b8', background: '#f8fafc', borderRadius: '8px', fontSize: '0.8rem' }}>
                  No cancelled or voided wholesale invoices.
                </div>
              ) : (
                <div style={{ overflowX: 'auto' }}>
                  <table className="table" style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.78rem' }}>
                    <thead>
                      <tr style={{ background: '#f8fafc', borderBottom: '1px solid #e2e8f0', textAlign: 'left', fontSize: '0.7rem', color: '#64748b' }}>
                        <th style={{ padding: '0.45rem' }}>Invoice #</th>
                        <th style={{ padding: '0.45rem' }}>Customer</th>
                        <th style={{ padding: '0.45rem' }}>Void Reason</th>
                        <th style={{ padding: '0.45rem', textAlign: 'right' }}>Amount</th>
                      </tr>
                    </thead>
                    <tbody>
                      {returns.voidedInvoices.map((v) => (
                        <tr key={v.id} style={{ borderBottom: '1px solid #f1f5f9' }}>
                          <td className="mono" style={{ padding: '0.45rem', fontWeight: 700, color: '#991b1b' }}>
                            {v.number}
                            <div style={{ fontSize: '0.68rem', color: '#64748b' }}>{v.bdate}</div>
                          </td>
                          <td style={{ padding: '0.45rem' }}>{v.customerName}</td>
                          <td style={{ padding: '0.45rem', color: '#64748b' }}>
                            {v.voidReason || '—'}
                            {v.voidedByName && <div style={{ fontSize: '0.68rem' }}>By {v.voidedByName}</div>}
                          </td>
                          <td className="mono" style={{ padding: '0.45rem', textAlign: 'right', fontWeight: 700 }}>{formatINR(v.totalMinor)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

const SummaryCard: React.FC<{
  label: string;
  value: string;
  sub?: string;
  icon: React.ReactNode;
  highlight?: boolean;
  valueColor?: string;
  iconBg?: string;
}> = ({ label, value, sub, icon, highlight, valueColor, iconBg }) => (
  <div
    className="card"
    style={{
      padding: '1rem 1.15rem',
      borderRadius: '14px',
      border: highlight ? '1px solid #3B1E36' : '1px solid #e2e8f0',
      background: highlight ? 'linear-gradient(135deg, #3B1E36 0%, #592C52 100%)' : '#fff',
      color: highlight ? '#fff' : '#0f172a',
      display: 'flex',
      flexDirection: 'column',
      justifyContent: 'space-between',
      gap: '0.5rem',
    }}
  >
    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.5rem' }}>
      <span style={{ fontSize: '0.73rem', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.03em', color: highlight ? 'rgba(255,255,255,0.85)' : '#64748b' }}>
        {label}
      </span>
      <span
        style={{
          width: '32px',
          height: '32px',
          borderRadius: '9px',
          background: highlight ? 'rgba(255,255,255,0.16)' : (iconBg || '#f1f5f9'),
          display: 'inline-flex',
          alignItems: 'center',
          justifyContent: 'center',
          flexShrink: 0,
        }}
      >
        {icon}
      </span>
    </div>
    <div className="mono" style={{ fontSize: '1.38rem', fontWeight: 800, color: highlight ? '#fff' : (valueColor || '#0f172a') }}>
      {value}
    </div>
    {sub && (
      <div style={{ fontSize: '0.74rem', color: highlight ? 'rgba(255,255,255,0.82)' : '#64748b' }}>
        {sub}
      </div>
    )}
  </div>
);

const MetricBox: React.FC<{
  label: string;
  value: string;
  note?: string;
  valueColor?: string;
  highlight?: boolean;
}> = ({ label, value, note, valueColor, highlight }) => (
  <div
    style={{
      padding: '0.85rem 1rem',
      borderRadius: '11px',
      border: highlight ? '1.5px solid #86efac' : '1px solid #e2e8f0',
      background: highlight ? '#f0fdf4' : '#f8fafc',
    }}
  >
    <div style={{ fontSize: '0.72rem', fontWeight: 700, color: '#64748b', textTransform: 'uppercase' }}>{label}</div>
    <div className="mono" style={{ fontSize: '1.2rem', fontWeight: 800, marginTop: '4px', color: valueColor || '#0f172a' }}>
      {value}
    </div>
    {note && <div style={{ fontSize: '0.71rem', color: '#64748b', marginTop: '2px' }}>{note}</div>}
  </div>
);
