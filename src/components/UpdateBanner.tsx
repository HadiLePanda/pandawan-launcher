import { AlertCircle, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useUpdaterStore } from '@/lib/updater-service';

export function UpdateBanner() {
  const { t } = useTranslation();
  const { status, error, dismissed, dismissBanner } = useUpdaterStore();
  if (dismissed || !error || (status !== 'available' && status !== 'ready')) return null;
  return (
    <div className="banner" role="alert">
      <span className="banner-text">
        <AlertCircle className="w-4 h-4" aria-hidden="true" />
        {status === 'ready' ? t('updateBanner.restartFailed') : t('updateBanner.downloadFailed')}
      </span>
      <button
        type="button"
        className="btn btn-sm btn-ghost"
        onClick={dismissBanner}
        aria-label={t('updateBanner.dismiss')}
        title={t('updateBanner.dismiss')}
      >
        <X className="w-4 h-4" />
      </button>
    </div>
  );
}
