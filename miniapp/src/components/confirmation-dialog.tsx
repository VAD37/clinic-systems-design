import { CheckCircle2, LoaderCircle, XCircle } from 'lucide-react';
import {
  TEXT_DIALOG_FAILURE_SUBTITLE,
  TEXT_DIALOG_FAILURE_SUPPORT,
  TEXT_DIALOG_FAILURE_TITLE,
  TEXT_DIALOG_PENDING_SUBTITLE,
  TEXT_DIALOG_PENDING_TITLE,
  TEXT_DIALOG_SUCCESS_CLOSE,
  TEXT_DIALOG_SUCCESS_SUBTITLE,
  TEXT_DIALOG_SUCCESS_TITLE,
} from '@/text';

export type DialogState = 'pending' | 'success' | 'failure' | 'hidden';

interface ConfirmationDialogProps {
  state: DialogState;
  onSuccessClose: () => void;
  onSupportClick: () => void;
}

export function ConfirmationDialog({
  state,
  onSuccessClose,
  onSupportClick,
}: ConfirmationDialogProps) {
  if (state === 'hidden') return null;

  return (
    // Full-screen backdrop — not dismissible while pending
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50"
      onClick={state === 'success' ? onSuccessClose : undefined}
    >
      {/* Card */}
      <div
        className="mx-6 w-full max-w-xs bg-white rounded-2xl shadow-2xl flex flex-col items-center px-8 py-10 text-center"
        onClick={(e) => e.stopPropagation()}
      >
        {state === 'pending' ? (
          <>
            <LoaderCircle
              className="w-20 h-20 text-primary animate-spin mb-6"
              strokeWidth={1.5}
            />
            <p className="text-xl font-semibold text-gray-800 leading-snug">
              {TEXT_DIALOG_PENDING_TITLE}
            </p>
            <p className="mt-2 text-sm text-gray-500">
              {TEXT_DIALOG_PENDING_SUBTITLE}
            </p>
          </>
        ) : state === 'success' ? (
          <>
            <div className="animate-[scale-in_0.3s_ease-out]">
              <CheckCircle2
                className="w-24 h-24 text-green-500 mb-6"
                strokeWidth={1.5}
              />
            </div>
            <p className="text-xl font-semibold text-gray-800 leading-snug">
              {TEXT_DIALOG_SUCCESS_TITLE}
            </p>
            <p className="mt-2 text-sm text-gray-500 whitespace-pre-line">
              {TEXT_DIALOG_SUCCESS_SUBTITLE}
            </p>
            <button
              onClick={onSuccessClose}
              className="mt-8 w-full bg-primary text-white py-3 rounded-full text-base font-medium active:scale-95 transition"
            >
              {TEXT_DIALOG_SUCCESS_CLOSE}
            </button>
          </>
        ) : (
          <>
            <div className="animate-[scale-in_0.3s_ease-out]">
              <XCircle
                className="w-24 h-24 text-red-500 mb-6"
                strokeWidth={1.5}
              />
            </div>
            <p className="text-xl font-semibold text-gray-800 leading-snug">
              {TEXT_DIALOG_FAILURE_TITLE}
            </p>
            <p className="mt-2 text-sm text-gray-500 whitespace-pre-line">
              {TEXT_DIALOG_FAILURE_SUBTITLE}
            </p>
            <button
              onClick={onSupportClick}
              className="mt-8 w-full bg-primary text-white py-3 rounded-full text-base font-medium active:scale-95 transition"
            >
              {TEXT_DIALOG_FAILURE_SUPPORT}
            </button>
          </>
        )}
      </div>
    </div>
  );
}
