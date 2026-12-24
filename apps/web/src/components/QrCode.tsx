import React, { useEffect, useState } from 'react';

export interface QrCodeProps {
  /** Text or URL to encode. */
  value: string;
  /** Pixel size of the rendered QR image. */
  size?: number;
  className?: string;
  label?: string;
}

/**
 * QR code renderer backed by the bundled `qrcode` package (loaded lazily so
 * it never blocks initial app startup). Works fully offline once loaded.
 */
export const QrCode: React.FC<QrCodeProps> = ({ value, size = 168, className, label }) => {
  const [dataUrl, setDataUrl] = useState<string>('');
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (!value) {
      setDataUrl('');
      return;
    }
    let cancelled = false;
    setFailed(false);
    void (async () => {
      try {
        const QR = await import('qrcode');
        const url = await QR.toDataURL(value, {
          width: size,
          margin: 1,
          errorCorrectionLevel: 'M',
          color: { dark: '#000000ff', light: '#ffffffff' },
        });
        if (!cancelled) setDataUrl(url);
      } catch {
        if (!cancelled) setFailed(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [size, value]);

  if (failed) return null;

  return (
    <div className={`qr-card ${className ?? ''}`.trim()}>
      {dataUrl ? (
        <img
          src={dataUrl}
          width={size}
          height={size}
          alt={label ?? `QR code for ${value}`}
          className="qr-card__img"
        />
      ) : (
        <div className="qr-card__placeholder" style={{ width: size, height: size }} aria-hidden="true" />
      )}
      {label && <span className="qr-card__label">{label}</span>}
    </div>
  );
};
