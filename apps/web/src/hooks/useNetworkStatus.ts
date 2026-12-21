import { useCallback, useEffect, useState } from 'react';
import { ConnectionStatus } from '../types/ide';

export interface NetworkStatusResult {
  isOnline: boolean;
  connectionStatus: ConnectionStatus;
  setReconnecting: (reconnecting: boolean) => void;
  retryConnection: () => void;
}

/**
 * Tracks browser online/offline status and transient reconnecting state.
 */
export function useNetworkStatus(): NetworkStatusResult {
  const [isOnline, setIsOnline] = useState<boolean>(
    typeof navigator !== 'undefined' ? navigator.onLine : true,
  );
  const [isReconnecting, setIsReconnecting] = useState<boolean>(false);

  useEffect(() => {
    const handleOnline = () => {
      setIsOnline(true);
      setIsReconnecting(true);
      const timer = window.setTimeout(() => setIsReconnecting(false), 1200);
      return () => window.clearTimeout(timer);
    };
    const handleOffline = () => {
      setIsOnline(false);
      setIsReconnecting(false);
    };

    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
    };
  }, []);

  const retryConnection = useCallback(() => {
    if (typeof navigator !== 'undefined' && navigator.onLine) {
      setIsReconnecting(true);
      window.setTimeout(() => setIsReconnecting(false), 900);
    } else {
      setIsOnline(false);
      setIsReconnecting(false);
    }
  }, []);

  const connectionStatus: ConnectionStatus = !isOnline
    ? 'offline'
    : isReconnecting
      ? 'reconnecting'
      : 'online';

  return {
    isOnline,
    connectionStatus,
    setReconnecting: setIsReconnecting,
    retryConnection,
  };
}
