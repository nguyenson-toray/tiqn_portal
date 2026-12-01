import React, { useCallback, useEffect, useState, useRef } from "react";
import { useParams, useLocation } from "react-router-dom";
import { useAtom, useAtomValue } from "jotai";
import { Box, Icon, Page, Text } from "zmp-ui";
import { openChat } from "zmp-sdk/apis";

import * as api from "@/api/endpoints";
import type { PayslipData, PayslipRow, PayslipSection, PayslipLine } from "@/api/types";
import { chatAtom, configAtom, employeeAtom, isReadOnlyAtom } from "@/store/auth";
import { viewedPayslipPeriodsAtom } from "@/store/data";
import { useAsyncAction } from "@/hooks/useApi";
import { getCachedPayslip, setCachedPayslip } from "@/utils/payslipCache";
import { formatCurrency, formatCurrencyRaw, formatDecimal, formatByUnit, formatDate } from "@/utils/format";
import ErrorState from "@/components/ErrorState";
import AppHeader from "@/components/AppHeader";
import { PayslipDetailSkeleton } from "@/components/Skeleton";

/** Client-side filter: hide non-header rows where both amount and quantity are 0/null */
function filterZeroRows(rows: PayslipRow[]): PayslipRow[] {
  return rows.filter((row) => {
    if (row.is_header) return true;
    const amtZero = row.amount == null || row.amount === 0;
    const qtyZero = row.quantity == null || row.quantity === 0;
    return !(amtZero && qtyZero);
  });
}

interface LocationState {
  published_on?: string;
  content_version?: string;
}

const PayslipDetailPage: React.FC = () => {
  const { period } = useParams<{ period: string }>();
  const location = useLocation();
  const locState = location.state as LocationState;
  const publishedOn = locState?.published_on || "";
  const contentVersion = locState?.content_version;
  const chat = useAtomValue(chatAtom);
  const config = useAtomValue(configAtom);
  const employee = useAtomValue(employeeAtom);
  const isReadOnly = useAtomValue(isReadOnlyAtom);

  const [viewedPeriods, setViewedPeriods] = useAtom(viewedPayslipPeriodsAtom);

  // Initial state from config: show_zero_lines=false → hide zeros; missing → show all
  const showZeroDefault = config?.payslip?.show_zero_lines ?? true;
  const [hideZero, setHideZero] = useState(!showZeroDefault);
  const [data, setData] = useState<PayslipData | null>(null);
  const fetchedRef = useRef(false);

  const { run: loadPayslip, loading, error } = useAsyncAction(
    useCallback(
      (p: string) => api.getPayslip(p, 1),
      [],
    ),
  );

  const fetchData = useCallback(() => {
    if (!period || loading) return;
    loadPayslip(period).then((result) => {
      if (result) {
        setData(result);
        setViewedPeriods((prev) => new Set(prev).add(period));
        // Persist to cache
        const pubOn = result.published_on || publishedOn;
        if (pubOn) {
          setCachedPayslip(period, pubOn, result, result.content_version);
        }
      }
    });
  }, [period, publishedOn, loadPayslip, setViewedPeriods]);

  // On mount: check persistent cache, then fetch if needed
  useEffect(() => {
    if (fetchedRef.current || !period) return;
    fetchedRef.current = true;

    if (publishedOn) {
      const cached = getCachedPayslip(period, publishedOn, contentVersion);
      if (cached) {
        setData(cached);
        setViewedPeriods((prev) => new Set(prev).add(period));
        return;
      }
    }

    fetchData();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const handleToggleZero = () => {
    setHideZero((prev) => !prev);
  };

  const handleChat = () => {
    if (chat) {
      const msg = chat.message || undefined;
      openChat({ type: chat.type, id: chat.id, ...(msg ? { message: msg } : {}) });
    }
  };

  const chatEnabled = !!chat && !isReadOnly;
  const [periodYear, periodMonth] = period ? period.split("-") : ["", ""];
  const periodLabel = periodMonth && periodYear ? `Kỳ lương tháng ${parseInt(periodMonth, 10)}/${periodYear}` : "Phiếu lương";
  const headerTitle = periodLabel;
  const periodRange = data
    ? `${formatDate(data.period_from)} – ${formatDate(data.period_to)}`
    : null;
  const hasRows = data?.rows && data.rows.length > 0;

  // Apply client-side zero filtering
  const displayRows = hasRows
    ? (hideZero ? filterZeroRows(data!.rows!) : data!.rows!)
    : null;

  return (
    <Page className="flex flex-col h-full bg-gray-50">
      <AppHeader title={headerTitle} showBack />

      {/* Period range — visually extends header */}
      {periodRange && (
        <Box className="bg-gradient-to-r from-[#006AF5] to-[#0050C8] px-4 pb-2 -mt-px">
          <Text size="xxSmall" className="text-blue-200 pl-8">{periodRange}</Text>
        </Box>
      )}

      {loading && !data && (
        <PayslipDetailSkeleton />
      )}

      {error && !data && (
        <ErrorState message={error} onRetry={fetchData} />
      )}

      {/* Chat with payroll staff */}
      {chatEnabled && (
        <button
          type="button"
          className="w-full px-4 py-3 bg-white border-b border-gray-100 flex items-center gap-3 active:bg-gray-50"
          onClick={handleChat}
        >
          <Box className="w-10 h-10 rounded-full bg-blue-50 flex items-center justify-center flex-shrink-0">
            <Icon icon="zi-chat" size={20} className="text-[#006AF5]" />
          </Box>
          <Box className="flex-1 text-left min-w-0">
            <Text size="small" className="font-medium text-[#006AF5]">
              {chat.label || "Chat với nhân viên phụ trách công, lương"}
            </Text>
            {chat.name && (
              <Text size="xxSmall" className="text-gray-400 truncate">
                {chat.name}
              </Text>
            )}
          </Box>
          <Icon icon="zi-chevron-right" size={16} className="text-gray-400" />
        </button>
      )}

      {data && (
        <div className="flex-1 overflow-auto pb-4">

          {/* Employee info */}
          {employee && (
            <Box className="mx-4 mt-3 bg-white rounded-xl border border-gray-100 px-3 py-2.5">
              <Box className="flex items-baseline justify-between">
                <Text size="small" className="font-semibold text-gray-800">{employee.full_name}</Text>
                <Text size="xSmall" className="text-gray-500 ml-2 flex-shrink-0">{employee.employee_id}</Text>
              </Box>
              {(employee.section || employee.group || employee.designation) && (
                <Text size="xxSmall" className="text-gray-400 mt-0.5">
                  {[employee.section, employee.group, employee.designation].filter(Boolean).join(" · ")}
                </Text>
              )}
            </Box>
          )}

          {/* Net pay + toggle */}
          <Box className="mx-4 mt-3 bg-[#006AF5] rounded-xl px-3 py-2.5 flex items-center gap-2">
            <Text size="small" className="text-blue-100 font-semibold flex-shrink-0">Thực lĩnh</Text>
            <Text className="font-bold text-lg text-white flex-1 text-right">
              {formatCurrency(data.net_pay)}
            </Text>
            <button
              type="button"
              className={`text-[10px] px-2 py-0.5 rounded-full flex-shrink-0 ${
                hideZero
                  ? "bg-white/25 text-white"
                  : "bg-white/15 text-blue-100"
              }`}
              onClick={handleToggleZero}
            >
              {hideZero ? "Hiện 0đ" : "Ẩn 0đ"}
            </button>
          </Box>

          {/* Rows table (1.3.0+) or fallback to sections */}
          {displayRows ? (
            <PayslipTable rows={displayRows} />
          ) : (
            <Box className="px-4 mt-3 space-y-2">
              {data.sections.map((section) => (
                <CompactSection key={section.key} section={section} />
              ))}
            </Box>
          )}

          {/* Note from HR (1.8.0) */}
          {data.note && (
            <Box className="mx-4 mt-3 bg-amber-50 border border-amber-200 rounded-xl px-3 py-2.5">
              <Text size="xSmall" className="font-semibold text-amber-700 mb-1">Ghi chú</Text>
              <Text size="small" className="text-amber-900 whitespace-pre-wrap">{data.note}</Text>
            </Box>
          )}
        </div>
      )}
    </Page>
  );
};

// ========================
// Rows-based table (1.3.0)
// ========================

function formatQuantity(qty: number | null, unit: "DAY" | "HOUR" | null): string | null {
  if (qty == null || unit == null) return null;
  if (qty === 0) return "–";
  const formatted = formatDecimal(qty);
  return unit === "DAY" ? `${formatted} ngày` : `${formatted} giờ`;
}

function formatAmount(amount: number | null): string {
  if (amount == null) return "";
  if (amount === 0) return "–";
  return formatCurrencyRaw(amount);
}

const PayslipTable: React.FC<{ rows: PayslipRow[] }> = React.memo(({ rows }) => {
  // If any row has display_label, use new layout (no separate STT column)
  const useDisplayLabel = rows.some((r) => r.display_label);

  return (
    <Box className="mx-4 mt-3 bg-white rounded-lg border border-gray-100 overflow-hidden">
      {/* Sticky header */}
      <div className="flex items-center px-2 py-1.5 bg-gray-50 border-b border-gray-200 sticky top-0 z-10">
        {!useDisplayLabel && (
          <span className="w-9 text-[11px] font-semibold text-gray-500 uppercase flex-shrink-0">STT</span>
        )}
        <span className="flex-1 text-[11px] font-semibold text-gray-500 uppercase">Nội dung</span>
        <span className="w-24 text-[11px] font-semibold text-gray-500 uppercase text-right flex-shrink-0">Số tiền</span>
      </div>

      {/* Data rows */}
      {rows.map((row, idx) => (
        <PayslipTableRow key={`${row.no}-${idx}`} row={row} useDisplayLabel={useDisplayLabel} />
      ))}
    </Box>
  );
});

const PayslipTableRow: React.FC<{ row: PayslipRow; useDisplayLabel: boolean }> = React.memo(({ row, useDisplayLabel }) => {
  const isNetPay = row.no === "9";
  const qty = formatQuantity(row.quantity, row.quantity_unit);
  const amt = formatAmount(row.amount);

  // Prefer display_label; fallback to legacy no + label + formula
  const labelText = row.display_label
    || (row.formula ? `${row.label} (${row.formula})` : row.label);

  if (isNetPay) {
    return (
      <div className="flex items-baseline px-2 py-1.5 bg-blue-50 border-t-2 border-[#006AF5]">
        {!useDisplayLabel && (
          <span className="w-9 text-[12px] font-bold text-[#006AF5] flex-shrink-0 tabular-nums">{row.no}</span>
        )}
        <span className="flex-1 text-[12px] font-bold text-[#006AF5] min-w-0 break-words">
          {labelText}
        </span>
        <span className="w-24 text-[12px] font-bold text-[#006AF5] text-right flex-shrink-0 tabular-nums whitespace-nowrap">
          {amt}
        </span>
      </div>
    );
  }

  return (
    <div
      className={`flex items-baseline px-2 py-1 ${
        row.is_header ? "bg-gray-50 border-t border-gray-100" : ""
      }`}
    >
      {!useDisplayLabel && (
        <span
          className={`w-9 text-[12px] flex-shrink-0 tabular-nums ${
            row.is_header ? "font-semibold text-gray-800" : "text-gray-400"
          }`}
        >
          {row.no}
        </span>
      )}
      <div className="flex-1 min-w-0">
        <span
          className={`text-[12px] break-words ${
            row.is_header ? "font-semibold text-gray-800" : "text-gray-600"
          } ${row.level === 1 ? "pl-4" : ""}`}
        >
          {labelText}
        </span>
        {qty && (
          <span className="text-[11px] text-gray-400 ml-1.5">
            · {qty}
          </span>
        )}
      </div>
      <span
        className={`w-24 text-[12px] text-right flex-shrink-0 tabular-nums whitespace-nowrap ${
          row.is_header ? "font-semibold text-gray-800" : "text-gray-700"
        }`}
      >
        {amt}
      </span>
    </div>
  );
});

// ============================
// Fallback: sections (< 1.3.0)
// ============================

const CompactSection: React.FC<{ section: PayslipSection }> = ({ section }) => {
  if (section.lines.length === 0) return null;

  const formatTotal = () => {
    if (section.total == null) return "";
    const prefix = section.sign === -1 ? "−" : "";
    if (section.unit === "VND") return `${prefix}${formatCurrency(section.total)}`;
    return `${prefix}${section.total}`;
  };

  return (
    <Box className="bg-white rounded-lg border border-gray-100 overflow-hidden">
      <Box className="flex items-center justify-between px-3 py-2 bg-gray-50">
        <Text size="xxSmall" className="font-semibold text-gray-700 uppercase tracking-wide">
          {section.label}
        </Text>
        {section.total != null && (
          <Text size="xSmall" className="font-bold text-gray-800">
            {formatTotal()}
          </Text>
        )}
      </Box>
      {section.lines.map((line, idx) => (
        <CompactLine key={`${line.code}-${idx}`} line={line} sectionSign={section.sign} depth={0} />
      ))}
    </Box>
  );
};

const CompactLine: React.FC<{ line: PayslipLine; sectionSign: -1 | 0 | 1; depth: number }> = ({
  line,
  sectionSign,
  depth,
}) => {
  const formattedAmount = formatByUnit(line.amount, line.unit);
  const displayAmount = sectionSign === -1 && line.amount > 0 ? `−${formattedAmount}` : formattedAmount;

  return (
    <>
      <Box
        className={`flex items-center justify-between px-3 py-1.5 ${
          depth > 0 ? "pl-6" : ""
        } ${line.is_total ? "bg-gray-50 border-t border-gray-100" : ""}`}
      >
        <Text
          size="xxSmall"
          className={`flex-1 mr-2 ${
            line.is_total ? "font-semibold text-gray-800" : "text-gray-600"
          } ${depth > 0 ? "text-gray-500" : ""}`}
        >
          {line.label}
        </Text>
        <Text
          size="xxSmall"
          className={`whitespace-nowrap ${
            line.is_total ? "font-semibold text-gray-800" : "text-gray-700"
          }`}
        >
          {displayAmount}
        </Text>
      </Box>
      {line.children.map((child, idx) => (
        <CompactLine
          key={`${child.code}-${idx}`}
          line={child}
          sectionSign={sectionSign}
          depth={depth + 1}
        />
      ))}
    </>
  );
};

export default PayslipDetailPage;
