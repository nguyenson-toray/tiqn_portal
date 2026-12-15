import React, { useCallback, useEffect, useState, useRef } from "react";
import { useParams, useLocation } from "react-router-dom";
import { useAtom, useAtomValue } from "jotai";
import { Box, Icon, Page, Text } from "zmp-ui";
import { openChat } from "zmp-sdk/apis";

import * as api from "@/api/endpoints";
import type { PayslipData, PayslipResponseData, PayslipRow, PayslipSection, PayslipLine } from "@/api/types";
import { chatAtom, configAtom, employeeAtom, isReadOnlyAtom } from "@/store/auth";
import { viewedPayslipPeriodsAtom } from "@/store/data";
import { useAsyncAction } from "@/hooks/useApi";
import { getCachedPayslip, setCachedPayslip, removeCachedPayslip } from "@/utils/payslipCache";
import { formatCurrency, formatCurrencyRaw, formatDecimal, formatByUnit, formatDate } from "@/utils/format";
import { enqueue, dequeue, processQueue, nowTimestamp } from "@/utils/requestQueue";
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

  // Feature flag
  const payslipResponseEnabled = !!config?.features?.payslip_response;

  // Initial state from config: show_zero_lines=false → hide zeros; missing → show all
  const showZeroDefault = config?.payslip?.show_zero_lines ?? true;
  const [hideZero, setHideZero] = useState(!showZeroDefault);
  const [data, setData] = useState<PayslipData | null>(null);
  const fetchedRef = useRef(false);

  // §10.4 — Payslip response state
  const [responseData, setResponseData] = useState<PayslipResponseData | null>(null);
  const [responseLoading, setResponseLoading] = useState(false);
  const [showSignature, setShowSignature] = useState(false);
  const [showQuestionConfirm, setShowQuestionConfirm] = useState(false);
  const viewedMarkedRef = useRef(false);

  const { run: loadPayslip, loading, error } = useAsyncAction(
    useCallback(
      (p: string) => api.getPayslip(p, 1, payslipResponseEnabled ? 1 : undefined),
      [payslipResponseEnabled],
    ),
  );

  // Load payslip response data (lightweight, no caching)
  const loadResponseData = useCallback(async () => {
    if (!period || !payslipResponseEnabled) return;
    setResponseLoading(true);
    try {
      const result = await api.getPayslipResponse(period);
      setResponseData(result);
    } catch {
      // Silently fail — response UI just won't show
    } finally {
      setResponseLoading(false);
    }
  }, [period, payslipResponseEnabled]);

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
        // Still load response data fresh
        loadResponseData();
        return;
      }
    }

    fetchData();
    loadResponseData();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // Process queue on mount
  useEffect(() => {
    if (!payslipResponseEnabled) return;
    processQueue((updatedPeriod) => {
      if (updatedPeriod === period) {
        // Payslip re-published — reload
        fetchData();
        loadResponseData();
      }
    });
  }, [payslipResponseEnabled]); // eslint-disable-line react-hooks/exhaustive-deps

  // mark_payslip_viewed — once per period per session when data is displayed
  useEffect(() => {
    if (!payslipResponseEnabled || !data || !period || viewedMarkedRef.current) return;
    viewedMarkedRef.current = true;

    const viewedAt = nowTimestamp();
    const clientRequestId = crypto.randomUUID();
    const pubOn = data.published_on || publishedOn;

    enqueue("mark_payslip_viewed", {
      period,
      published_on: pubOn,
      viewed_at: viewedAt,
      client_request_id: clientRequestId,
    }, clientRequestId).then(() => {
      api.markPayslipViewed({ period, published_on: pubOn, viewed_at: viewedAt, client_request_id: clientRequestId })
        .then((result) => {
          if (!result.recorded && result.reason === "PAYSLIP_UPDATED") {
            removeCachedPayslip(period);
            fetchData();
            loadResponseData();
          }
        })
        .catch(() => { /* queue will retry */ });
    });
  }, [data, payslipResponseEnabled]); // eslint-disable-line react-hooks/exhaustive-deps

  // --- Handlers ---

  const handleToggleZero = () => {
    setHideZero((prev) => !prev);
  };

  const handleChat = () => {
    if (chat) {
      const msg = chat.message || undefined;
      openChat({ type: chat.type, id: chat.id, ...(msg ? { message: msg } : {}) });
    }
  };

  const handleConfirmDone = (updated: PayslipResponseData) => {
    setResponseData(updated);
    setShowSignature(false);
  };

  // If already confirmed, show confirm dialog first; otherwise go straight
  const handleQuestionClick = () => {
    if (!responseData?.chat || !period) return;
    if (isConfirmed) {
      setShowQuestionConfirm(true);
    } else {
      doSendQuestion();
    }
  };

  const doSendQuestion = () => {
    if (!responseData?.chat || !period) return;
    setShowQuestionConfirm(false);

    // Open chat immediately
    const c = responseData.chat;
    const msg = c.message || undefined;
    openChat({ type: c.type, id: c.id, ...(msg ? { message: msg } : {}) });

    // Enqueue + fire API in background
    const askedAt = nowTimestamp();
    const clientRequestId = crypto.randomUUID();
    const pubOn = data?.published_on || publishedOn;
    enqueue("ask_payslip_question", {
      period,
      published_on: pubOn,
      asked_at: askedAt,
      client_request_id: clientRequestId,
    }, clientRequestId).then(() => {
      api.askPayslipQuestion({ period, published_on: pubOn, asked_at: askedAt, client_request_id: clientRequestId })
        .then((result) => setResponseData(result))
        .catch(() => { /* queue will retry */ });
    });
  };

  const handleSignatureImgError = () => {
    // Signature URL expired — reload response data for fresh URL
    loadResponseData();
  };

  const handlePayslipUpdated = () => {
    if (!period) return;
    removeCachedPayslip(period);
    fetchData();
    loadResponseData();
  };

  // --- Derived ---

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

  // Response UI logic
  const showResponseUI = payslipResponseEnabled && responseData;
  const isConfirmed = responseData?.status === "CONFIRMED";
  const isExpired = !responseData?.can_confirm && !responseData?.can_question && !!responseData?.deadline;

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

          {/* §10.4 — Response: prompt / confirmed / questioned (ĐẦU phiếu) */}
          {showResponseUI && (
            <Box className="mx-4 mt-3">
              {/* === CONFIRMED === */}
              {isConfirmed && responseData.confirmation.confirmed_on ? (
                <Box className="bg-green-50 border border-green-200 rounded-xl px-3 py-2.5">
                  <Box className="flex items-start gap-2">
                    <Text className="text-green-600 text-base leading-none mt-0.5">✓</Text>
                    <Box className="flex-1">
                      <Text size="small" className="font-semibold text-green-800">
                        Đã xác nhận lúc {formatDate(responseData.confirmation.confirmed_on.split(" ")[0])}
                        {responseData.confirmation.confirmed_on.includes(" ") &&
                          ` ${responseData.confirmation.confirmed_on.split(" ")[1].substring(0, 5)}`}
                      </Text>
                      {responseData.confirmation.signature_url && (
                        <img
                          src={responseData.confirmation.signature_url}
                          alt="Chữ ký"
                          className="mt-2 max-h-16 rounded border border-green-100"
                          onError={handleSignatureImgError}
                        />
                      )}
                    </Box>
                  </Box>
                </Box>
              ) : responseData.status === "QUESTIONED" ? (
                /* === QUESTIONED === */
                <>
                  <Box className="bg-red-50 border border-red-200 rounded-xl px-3 py-2.5">
                    <Text size="xSmall" className="font-semibold text-red-700">Đang thắc mắc</Text>
                    <Text size="xxSmall" className="text-red-800 mt-1">
                      Bạn đã gửi thắc mắc. Sau khi được giải đáp, bấm ĐÚNG và ký để xác nhận phiếu lương.
                    </Text>
                  </Box>
                  {(responseData.can_confirm || responseData.can_question) && (
                    <Box className="mt-3 flex gap-6">
                      {responseData.can_confirm && (
                        <button
                          type="button"
                          className="flex-1 h-12 rounded-xl bg-green-600 active:bg-green-700 text-white font-bold text-sm uppercase tracking-wide"
                          onClick={() => setShowSignature(true)}
                        >
                          ĐÚNG
                        </button>
                      )}
                      {responseData.can_question && (
                        <button
                          type="button"
                          className="flex-1 h-12 rounded-xl bg-red-600 active:bg-red-700 text-white font-bold text-sm uppercase tracking-wide"
                          onClick={handleQuestionClick}
                        >
                          CÓ THẮC MẮC
                        </button>
                      )}
                    </Box>
                  )}
                </>
              ) : responseData.prompt ? (
                /* === CHƯA TRẢ LỜI === */
                <>
                  <Box className="bg-blue-50 border border-blue-200 rounded-xl px-3 py-2.5 flex gap-2">
                    <Text className="text-blue-600 text-base leading-none mt-0.5">ℹ</Text>
                    <Text size="small" className="text-blue-800 flex-1 whitespace-pre-line">
                      {responseData.prompt}
                    </Text>
                  </Box>
                  {(responseData.can_confirm || responseData.can_question) && (
                    <Box className="mt-3 flex gap-6">
                      {responseData.can_confirm && (
                        <button
                          type="button"
                          className="flex-1 h-12 rounded-xl bg-green-600 active:bg-green-700 text-white font-bold text-sm uppercase tracking-wide"
                          onClick={() => setShowSignature(true)}
                        >
                          ĐÚNG
                        </button>
                      )}
                      {responseData.can_question && (
                        <button
                          type="button"
                          className="flex-1 h-12 rounded-xl bg-red-600 active:bg-red-700 text-white font-bold text-sm uppercase tracking-wide"
                          onClick={handleQuestionClick}
                        >
                          CÓ THẮC MẮC
                        </button>
                      )}
                    </Box>
                  )}
                </>
              ) : null}

              {/* Expired message */}
              {isExpired && (
                <Text size="xSmall" className="text-gray-400 mt-2 text-center">
                  Đã hết hạn phản hồi ({formatDate(responseData.deadline!)})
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

          {/* CONFIRMED: guidance + light question button at bottom */}
          {showResponseUI && isConfirmed && responseData.can_question && (
            <Box className="mx-4 mt-4">
              <Text size="xxSmall" className="text-gray-400 text-center">
                Bạn đã xác nhận phiếu lương này. Nếu phát hiện chưa đúng, bạn vẫn có thể bấm CÓ THẮC MẮC để trao đổi với phòng Nhân sự.
              </Text>
              <button
                type="button"
                className="w-full h-12 mt-3 rounded-xl border-2 border-red-500 bg-white active:bg-red-50 text-red-600 font-bold text-sm uppercase tracking-wide"
                onClick={handleQuestionClick}
              >
                CÓ THẮC MẮC
              </button>
            </Box>
          )}
        </div>
      )}

      {/* Question confirmation dialog (only when already confirmed) */}
      {showQuestionConfirm && (
        <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center px-6">
          <div className="bg-white rounded-2xl w-full max-w-sm px-5 py-5">
            <Text size="normal" className="font-bold text-gray-900">
              Gửi thắc mắc về phiếu lương?
            </Text>
            <Text size="small" className="text-gray-600 mt-2">
              Xác nhận trước đây của bạn sẽ được huỷ. Sau khi trao đổi xong với phòng Nhân sự, bạn mở lại phiếu, bấm ĐÚNG và ký xác nhận lại.
            </Text>
            <Box className="flex gap-3 mt-5">
              <button
                type="button"
                className="flex-1 h-11 rounded-xl border border-gray-300 bg-white active:bg-gray-50 text-gray-700 font-semibold text-sm"
                onClick={() => setShowQuestionConfirm(false)}
              >
                Huỷ
              </button>
              <button
                type="button"
                className="flex-1 h-11 rounded-xl bg-red-600 active:bg-red-700 text-white font-semibold text-sm"
                onClick={doSendQuestion}
              >
                Gửi thắc mắc
              </button>
            </Box>
          </div>
        </div>
      )}

      {/* Signature modal */}
      {showSignature && responseData && period && (
        <SignatureModal
          period={period}
          publishedOn={data?.published_on || publishedOn}
          statement={responseData.confirmation.statement}
          onDone={handleConfirmDone}
          onClose={() => setShowSignature(false)}
          onPayslipUpdated={handlePayslipUpdated}
        />
      )}
    </Page>
  );
};

// ===========================
// Signature Modal (§10.4 §2)
// ===========================

interface SignatureModalProps {
  period: string;
  publishedOn: string;
  statement: string;
  onDone: (updated: PayslipResponseData) => void;
  onClose: () => void;
  onPayslipUpdated: () => void;
}

const SignatureModal: React.FC<SignatureModalProps> = ({
  period, publishedOn, statement, onDone, onClose, onPayslipUpdated,
}) => {
  const [agreed, setAgreed] = useState(false);
  const [sending, setSending] = useState(false);
  const [hasStrokes, setHasStrokes] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const isDrawingRef = useRef(false);
  const lastPointRef = useRef<{ x: number; y: number } | null>(null);

  // Setup canvas
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const dpr = window.devicePixelRatio || 1;
    const rect = canvas.getBoundingClientRect();
    canvas.width = rect.width * dpr;
    canvas.height = rect.height * dpr;
    const ctx = canvas.getContext("2d");
    if (ctx) {
      ctx.scale(dpr, dpr);
      ctx.lineCap = "round";
      ctx.lineJoin = "round";
      ctx.lineWidth = 3;
      ctx.strokeStyle = "#000";
    }
  }, []);

  const getPoint = (e: React.TouchEvent | React.MouseEvent) => {
    const canvas = canvasRef.current!;
    const rect = canvas.getBoundingClientRect();
    const touch = "touches" in e ? e.touches[0] || e.changedTouches[0] : e;
    return { x: (touch as any).clientX - rect.left, y: (touch as any).clientY - rect.top };
  };

  const startDraw = (e: React.TouchEvent | React.MouseEvent) => {
    e.preventDefault();
    isDrawingRef.current = true;
    lastPointRef.current = getPoint(e);
  };

  const draw = (e: React.TouchEvent | React.MouseEvent) => {
    if (!isDrawingRef.current) return;
    e.preventDefault();
    const ctx = canvasRef.current?.getContext("2d");
    if (!ctx || !lastPointRef.current) return;
    const point = getPoint(e);
    ctx.beginPath();
    ctx.moveTo(lastPointRef.current.x, lastPointRef.current.y);
    ctx.lineTo(point.x, point.y);
    ctx.stroke();
    lastPointRef.current = point;
    if (!hasStrokes) setHasStrokes(true);
  };

  const endDraw = () => {
    isDrawingRef.current = false;
    lastPointRef.current = null;
  };

  const clearCanvas = () => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (ctx) ctx.clearRect(0, 0, canvas.width, canvas.height);
    setHasStrokes(false);
  };

  const handleSubmit = async () => {
    if (!agreed || !hasStrokes || sending) return;
    setErrorMsg(null);

    const canvas = canvasRef.current;
    if (!canvas) return;

    // Export PNG data URL
    const signature = canvas.toDataURL("image/png");
    // Check size ≤ 300KB
    const sizeBytes = Math.round((signature.length - "data:image/png;base64,".length) * 0.75);
    if (sizeBytes > 300 * 1024) {
      setErrorMsg("Chữ ký quá lớn, vui lòng ký lại đơn giản hơn.");
      return;
    }

    const signedAt = nowTimestamp();
    const clientRequestId = crypto.randomUUID();

    // Enqueue first
    await enqueue("confirm_payslip", {
      period,
      published_on: publishedOn,
      agreed: 1,
      signature,
      signed_at: signedAt,
      client_request_id: clientRequestId,
    }, clientRequestId);

    setSending(true);

    try {
      const result = await api.confirmPayslip({
        period,
        published_on: publishedOn,
        agreed: 1,
        signature,
        signed_at: signedAt,
        client_request_id: clientRequestId,
      });

      // Success — remove from queue
      await dequeue(clientRequestId);

      onDone(result);
    } catch (err: any) {
      if (err?.name === "ApiException") {
        const code = err.code;
        const field = err.field;
        const reason = err.details?.reason;

        // Remove from queue for terminal validation errors
        await dequeue(clientRequestId);

        if (code === "VALIDATION" && (field === "signature" || field === "agreed")) {
          setErrorMsg(err.message || "Chữ ký không hợp lệ, vui lòng ký lại.");
          clearCanvas();
          setAgreed(false);
        } else if (code === "VALIDATION" && reason === "PAYSLIP_UPDATED") {
          setErrorMsg("Phiếu lương đã được cập nhật. Vui lòng xem lại và ký lại.");
          setTimeout(() => {
            onClose();
            onPayslipUpdated();
          }, 2000);
        } else if (code === "VALIDATION" && reason === "RESPONSE_CLOSED") {
          setErrorMsg(err.message || "Đã hết hạn phản hồi.");
        } else {
          setErrorMsg(err.message || "Có lỗi xảy ra.");
        }
      } else {
        // Network error — keep in queue
        setErrorMsg("Chưa gửi được, app sẽ tự gửi lại khi có mạng.");
        setTimeout(() => onClose(), 2000);
      }
    } finally {
      setSending(false);
    }
  };

  const canSubmit = agreed && hasStrokes && !sending;

  return (
    <div className="fixed inset-0 z-50 bg-black/50 flex items-end">
      <div className="bg-white w-full rounded-t-2xl max-h-[90vh] overflow-auto">
        {/* Header */}
        <Box className="flex items-center justify-between px-4 pt-4 pb-2">
          <Text size="large" className="font-bold text-gray-900">Xác nhận phiếu lương</Text>
          <button type="button" onClick={onClose} className="p-1" aria-label="Đóng">
            <Icon icon="zi-close" size={24} className="text-gray-400" />
          </button>
        </Box>

        {/* Statement */}
        <Box className="px-4 pb-3">
          <Text size="small" className="text-gray-700 whitespace-pre-line">{statement}</Text>
        </Box>

        {/* Agreement checkbox */}
        <Box className="px-4 pb-3">
          <label className="flex items-start gap-3 cursor-pointer">
            <input
              type="checkbox"
              checked={agreed}
              onChange={(e) => setAgreed(e.target.checked)}
              className="mt-0.5 w-5 h-5 rounded border-gray-300 text-green-600 focus:ring-green-500"
            />
            <Text size="small" className="text-gray-800 font-medium">Tôi xác nhận</Text>
          </label>
        </Box>

        {/* Signature canvas */}
        <Box className="px-4 pb-2">
          <Text size="xxSmall" className="text-gray-400 mb-1">Dùng ngón tay ký tên vào khung bên dưới</Text>
          <div className="relative border-2 border-dashed border-gray-300 rounded-xl bg-white">
            <canvas
              ref={canvasRef}
              className="w-full touch-none"
              style={{ height: 160 }}
              onTouchStart={startDraw}
              onTouchMove={draw}
              onTouchEnd={endDraw}
              onMouseDown={startDraw}
              onMouseMove={draw}
              onMouseUp={endDraw}
              onMouseLeave={endDraw}
            />
          </div>
          <button
            type="button"
            className="mt-2 px-4 py-1.5 rounded-lg border border-gray-300 bg-gray-50 active:bg-gray-100 text-xs font-medium text-gray-600"
            onClick={clearCanvas}
          >
            Ký lại
          </button>
        </Box>

        {/* Error */}
        {errorMsg && (
          <Box className="px-4 pb-2">
            <Text size="xSmall" className="text-red-600">{errorMsg}</Text>
          </Box>
        )}

        {/* Submit */}
        <Box className="px-4 pb-6 pt-2">
          <button
            type="button"
            className={`w-full h-12 rounded-xl font-bold text-sm uppercase tracking-wide ${
              canSubmit
                ? "bg-green-600 active:bg-green-700 text-white"
                : "bg-gray-200 text-gray-400 cursor-not-allowed"
            }`}
            onClick={handleSubmit}
            disabled={!canSubmit}
          >
            {sending ? "Đang gửi…" : "GỬI"}
          </button>
        </Box>
      </div>
    </div>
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
