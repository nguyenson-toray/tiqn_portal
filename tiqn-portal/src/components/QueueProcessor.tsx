import React, { useEffect } from "react";
import { useAtomValue } from "jotai";
import { configAtom } from "@/store/auth";
import { processQueue } from "@/utils/requestQueue";

/**
 * Headless component that processes the offline request queue on:
 * - App mount (layout renders)
 * - Network restored (online event)
 * - App returns to foreground (visibilitychange)
 *
 * Only active when payslip_response feature is enabled.
 */
const QueueProcessor: React.FC = () => {
  const config = useAtomValue(configAtom);
  const enabled = !!config?.features?.payslip_response;

  useEffect(() => {
    if (!enabled) return;

    // Process on mount
    processQueue();

    // Process when network restored
    const handleOnline = () => processQueue();
    window.addEventListener("online", handleOnline);

    // Process when app returns to foreground
    const handleVisibility = () => {
      if (document.visibilityState === "visible") processQueue();
    };
    document.addEventListener("visibilitychange", handleVisibility);

    return () => {
      window.removeEventListener("online", handleOnline);
      document.removeEventListener("visibilitychange", handleVisibility);
    };
  }, [enabled]);

  return null;
};

export default QueueProcessor;
