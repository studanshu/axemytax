import { ReactNode, useEffect } from "react";
import { useLocation } from "react-router-dom";
import { isLlpApplicationPath } from "api/llpStaging";
import {
  AnalyticsContext,
  AnalyticsEvent,
  PageViewEvent,
} from "./AnalyticsContext";

interface AnalyticsProviderProps {
  children: ReactNode;
  trackingId?: string;
  debug?: boolean;
}

declare global {
  interface Window {
    gtag?: (...args: any[]) => void;
    dataLayer?: any[];
  }
}

const AnalyticsProvider = ({
  children,
  trackingId,
  debug = false,
}: AnalyticsProviderProps) => {
  const { pathname } = useLocation();
  // The LLP application route carries sensitive draft data (draft id in
  // the URL fragment): no analytics init, page view, or event there.
  const analyticsSuppressed = isLlpApplicationPath(pathname);
  const isSuppressedNow = () =>
    typeof window !== "undefined" &&
    isLlpApplicationPath(window.location.pathname);

  useEffect(() => {
    // Only initialize if tracking ID is provided
    if (!trackingId) {
      if (debug) {
        console.warn("Google Analytics: No tracking ID provided");
      }
      return;
    }

    // Official GA opt-out switch: while on the LLP route, gtag must not
    // send. On a direct landing there the script is never loaded until
    // the visitor leaves for a marketing page.
    const disableKey = `ga-disable-${trackingId}`;
    if (analyticsSuppressed) {
      (window as any)[disableKey] = true;
      return;
    }
    (window as any)[disableKey] = false;

    // Check if gtag is already loaded
    if (window.gtag) {
      if (debug) {
        console.log("Google Analytics: Already initialized");
      }
      return;
    }

    // Initialize dataLayer
    window.dataLayer = window.dataLayer || [];
    window.gtag = function gtag() {
      window.dataLayer!.push(arguments);
    };

    // Configure gtag
    window.gtag("js", new Date());
    window.gtag("config", trackingId, {
      send_page_view: true, // Initial view + enhanced measurement handles SPA history
    });

    // Load Google Analytics script
    const script = document.createElement("script");
    script.async = true;
    script.src = `https://www.googletagmanager.com/gtag/js?id=${trackingId}`;
    document.head.appendChild(script);

    if (debug) {
      console.log(`Google Analytics initialized with ID: ${trackingId}`);
    }

    // Keep the shared tag loaded across provider remounts.
  }, [trackingId, debug, analyticsSuppressed]);

  const trackEvent = ({ category, action, label, value }: AnalyticsEvent) => {
    if (isSuppressedNow()) {
      return;
    }
    if (!window.gtag) {
      if (debug) {
        console.log("Analytics Event (not sent):", {
          category,
          action,
          label,
          value,
        });
      }
      return;
    }

    window.gtag("event", action, {
      event_category: category,
      event_label: label,
      value: value,
    });

    if (debug) {
      console.log("Analytics Event:", { category, action, label, value });
    }
  };

  const trackPageView = ({ path, title }: PageViewEvent) => {
    if (isSuppressedNow()) {
      return;
    }
    if (!window.gtag || !trackingId) {
      if (debug) {
        console.log("Page View (not sent):", { path, title });
      }
      return;
    }

    window.gtag("config", trackingId, {
      page_path: path,
      page_title: title,
    });

    if (debug) {
      console.log("Page View:", { path, title });
    }
  };

  const setUserId = (userId: string) => {
    if (isSuppressedNow()) {
      return;
    }
    if (!window.gtag) {
      if (debug) {
        console.log("Set User ID (not sent):", userId);
      }
      return;
    }

    window.gtag("set", { user_id: userId });

    if (debug) {
      console.log("Set User ID:", userId);
    }
  };

  const setUserProperties = (properties: Record<string, any>) => {
    if (isSuppressedNow()) {
      return;
    }
    if (!window.gtag) {
      if (debug) {
        console.log("Set User Properties (not sent):", properties);
      }
      return;
    }

    window.gtag("set", "user_properties", properties);

    if (debug) {
      console.log("Set User Properties:", properties);
    }
  };

  return (
    <AnalyticsContext.Provider
      value={{
        trackEvent,
        trackPageView,
        setUserId,
        setUserProperties,
      }}
    >
      {children}
    </AnalyticsContext.Provider>
  );
};

export default AnalyticsProvider;
