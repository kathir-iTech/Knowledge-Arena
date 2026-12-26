"use client";

import { useEffect, useRef } from 'react';

export type FocusLossKind = 'tab_switch' | 'window_blur' | 'focus_loss';

export const usePageFocusChange = (
  onFocusLoss: (kind: FocusLossKind) => void,
  enabled: boolean = true
) => {
  const callbackRef = useRef(onFocusLoss);
  const enabledRef = useRef(enabled);

  useEffect(() => {
    callbackRef.current = onFocusLoss;
    enabledRef.current = enabled;

    const handleVisibilityChange = () => {
      if (document.hidden && enabledRef.current) {
        callbackRef.current('tab_switch');
      }
    };

    const handleBlur = () => {
      if (enabledRef.current) {
        callbackRef.current('window_blur');
      }
    };

    const handlePageHide = () => {
      if (enabledRef.current) {
        callbackRef.current('focus_loss');
      }
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('blur', handleBlur);
    window.addEventListener('pagehide', handlePageHide);

    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('blur', handleBlur);
      window.removeEventListener('pagehide', handlePageHide);
    };
  }, [onFocusLoss, enabled]);
};
