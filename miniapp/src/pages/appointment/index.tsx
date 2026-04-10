import { useEffect, useState } from 'react';
import { useAtomValue } from 'jotai';
import { Calendar, Clock, User, Phone, MapPin, FileText, MessageSquareText, ClipboardList, LoaderCircle } from 'lucide-react';
import { DayPicker } from 'react-day-picker';
import 'react-day-picker/dist/style.css';
import { authorize, closeApp, getPhoneNumber, getSetting, getUserInfo } from 'zmp-sdk/apis';
import { TRANSLATIONS, type Language } from '@/text';
import { fetchUserProfile, normalizeVietnamesePhone, submitAppointment } from '@/utils/api';
import { formatScheduledAtForApi } from '@/utils/api-contract';
import { ConfirmationDialog, type DialogState } from '@/components/confirmation-dialog';
import { clinicConfigState } from '@/state';
import { getSlotsForDate, getHoursForDate, getOverrideNote, buildClosedMatcher } from '@/utils/schedule';

const PHONE_ALLOWED_CHARS_RE = /^[+\d\s().-]+$/;
type AuthorizeScopes = NonNullable<Parameters<typeof authorize>[0]>['scopes'];
type ZaloScope = NonNullable<AuthorizeScopes>[number];
const SCOPE_USER_PHONE: ZaloScope = 'scope.userPhonenumber';

function isScopeGranted(value: unknown, scope: string): boolean {
  if (!value || typeof value !== 'object') return false;
  const root = value as Record<string, unknown>;

  if (typeof root[scope] === 'boolean') {
    return root[scope] === true;
  }

  const authSetting = root.authSetting;
  if (authSetting && typeof authSetting === 'object') {
    const authObj = authSetting as Record<string, unknown>;
    if (typeof authObj[scope] === 'boolean') return authObj[scope] === true;
  }

  return false;
}

// Soft check only: warns on unusual formats but does not block submit.
function isLikelyPhoneNumber(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return true;
  if (!PHONE_ALLOWED_CHARS_RE.test(trimmed)) return false;

  const firstPlusIndex = trimmed.indexOf('+');
  if (firstPlusIndex > 0) return false;
  if (firstPlusIndex === 0 && trimmed.slice(1).includes('+')) return false;

  const digits = trimmed.replace(/\D/g, '');
  if (digits.length < 7 || digits.length > 16) return false;

  // Keep VN-friendly without strict parsing.
  if (trimmed.startsWith('+84') || digits.startsWith('84')) {
    return digits.length >= 9 && digits.length <= 12;
  }
  if (trimmed.startsWith('0')) {
    return digits.length >= 9 && digits.length <= 11;
  }

  return true;
}


function AppointmentPage() {
  const config = useAtomValue(clinicConfigState);
  const [language, setLanguage] = useState<Language>('vi');
  const [selectedDate, setSelectedDate] = useState<Date>();
  const [selectedTime, setSelectedTime] = useState<string>('');
  const [dialogState, setDialogState] = useState<DialogState>('hidden');
  const [hasPromptedQuickImport, setHasPromptedQuickImport] = useState(false);
  const [isInitPhoneSyncLoading, setIsInitPhoneSyncLoading] = useState(false);
  const [formData, setFormData] = useState({
    name: '',
    phone: '',        // optional
    address: '',      // optional
    symptoms: '',
    additionalHelp: '', // optional
  });

  const t = (key: keyof typeof TRANSLATIONS) => TRANSLATIONS[key][language];
  const showPhoneWarning = !!formData.phone.trim() && !isLikelyPhoneNumber(formData.phone);

  // On mount: always fetch user profile from backend (fires in parallel with Jotai clinic config load).
  // Shows loading screen for up to 5 seconds. Auto-fills empty name/phone if IDs match.
  useEffect(() => {
    let isMounted = true;
    setIsInitPhoneSyncLoading(true);

    const loadingTimeout = setTimeout(() => {
      if (isMounted) setIsInitPhoneSyncLoading(false);
    }, 5_000);

    void (async () => {
      try {
        const setting = await getSetting({}).catch(() => null);
        const grantedPhone = isScopeGranted(setting, SCOPE_USER_PHONE);

        let phoneToken: string | undefined;
        if (grantedPhone) {
          try {
            const { token } = await getPhoneNumber();
            phoneToken = token || undefined;
          } catch { /* ignore — continue without phone token */ }
        }

        // Best-effort SDK user ID for cross-check (no permission needed for basic profile)
        let sdkUserId: string | undefined;
        try {
          const { userInfo } = await getUserInfo({ autoRequestPermission: false, avatarType: 'normal' });
          sdkUserId = userInfo?.id ?? undefined;
        } catch { /* ignore */ }

        const profile = await fetchUserProfile(phoneToken);

        if (!isMounted || !profile) return;

        // ID cross-check: skip auto-fill if SDK ID is known and doesn't match backend
        if (sdkUserId && profile.id !== sdkUserId) return;

        const normalizedPhone = normalizeVietnamesePhone(profile.phone);
        setFormData((prev) => ({
          ...prev,
          name:  prev.name.trim()  ? prev.name  : (profile.name ?? ''),
          phone: prev.phone.trim() ? prev.phone : (normalizedPhone ?? ''),
        }));
      } catch { /* ignore — form remains empty, user fills manually */ }
      finally {
        clearTimeout(loadingTimeout);
        if (isMounted) setIsInitPhoneSyncLoading(false);
      }
    })();

    return () => {
      isMounted = false;
      clearTimeout(loadingTimeout);
    };
  }, []);

  // Triggered on phone field first focus — asks for phone permission if not yet granted,
  // then fetches updated profile with phone token and auto-fills the phone field.
  const requestPhoneOnce = () => {
    if (hasPromptedQuickImport) return;
    setHasPromptedQuickImport(true);

    void (async () => {
      try {
        const setting = await getSetting({});
        // Already granted → phone was fetched (or attempted) during init
        if (isScopeGranted(setting, SCOPE_USER_PHONE)) return;

        const scopeResult = await authorize({ scopes: [SCOPE_USER_PHONE] });
        if (scopeResult[SCOPE_USER_PHONE] !== true) return; // user declined

        const { token: phoneToken } = await getPhoneNumber();
        if (!phoneToken) return;

        setIsInitPhoneSyncLoading(true);
        const loadingTimeout = setTimeout(() => setIsInitPhoneSyncLoading(false), 5_000);

        try {
          let sdkUserId: string | undefined;
          try {
            const { userInfo } = await getUserInfo({ autoRequestPermission: false, avatarType: 'normal' });
            sdkUserId = userInfo?.id ?? undefined;
          } catch { /* ignore */ }

          const profile = await fetchUserProfile(phoneToken);
          if (!profile) return;
          if (sdkUserId && profile.id !== sdkUserId) return;

          const normalizedPhone = normalizeVietnamesePhone(profile.phone);
          setFormData((prev) => ({
            ...prev,
            phone: prev.phone.trim() ? prev.phone : (normalizedPhone ?? ''),
          }));
        } finally {
          clearTimeout(loadingTimeout);
          setIsInitPhoneSyncLoading(false);
        }
      } catch { /* user can continue with manual input */ }
    })();
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedDate || !selectedTime) return;

    setDialogState('pending');

    try {
      await submitAppointment({
        name: formData.name,
        symptoms: formData.symptoms,
        scheduledAt: formatScheduledAtForApi(selectedDate, selectedTime),
        phone: formData.phone || undefined,
        address: formData.address || undefined,
        additionalHelp: formData.additionalHelp || undefined,
      });

      setDialogState('success');
    } catch {
      setDialogState('failure');
    }
  };

  const handleSuccessClose = () => { void closeApp(); };

  // Failure: hide dialog so user can retry with their data still intact
  const handleSupportClick = () => setDialogState('hidden');

  // Time slots and hours derived from server config (or defaults)
  const availableTimeSlots = selectedDate ? getSlotsForDate(selectedDate, config) : [];
  const todayHours = selectedDate ? getHoursForDate(selectedDate, config) : null;
  const overrideNote = selectedDate ? getOverrideNote(selectedDate, config) : undefined;

  // Selectable date range: today → +2 months, minus fully-closed dates
  const maxDate = new Date();
  maxDate.setMonth(maxDate.getMonth() + 2);
  const disabledDays = [
    { before: new Date() },
    { after: maxDate },
    buildClosedMatcher(config),
  ];

  return (
    <div className="bg-white">
      {isInitPhoneSyncLoading && (
        <div className="fixed inset-0 z-30 flex items-center justify-center bg-black/35 px-6">
          <div className="w-full max-w-xs rounded-2xl bg-white px-6 py-7 text-center shadow-2xl">
            <LoaderCircle className="mx-auto h-10 w-10 animate-spin text-primary" strokeWidth={1.5} />
            <p className="mt-3 text-sm text-gray-700">{language === 'vi' ? 'Dang lay thong tin...' : 'Fetching info...'}</p>
          </div>
        </div>
      )}

      <ConfirmationDialog
        state={dialogState}
        onSuccessClose={handleSuccessClose}
        onSupportClick={handleSupportClick}
      />
      <form onSubmit={handleSubmit} className="p-6 space-y-6">
        {/* Date Selection — language toggle lives here, right side */}
        <div>
          <div className="flex items-center justify-between mb-3">
            <div className="flex items-center gap-2">
              {/* Original: text-blue-600 */}
              <Calendar className="w-5 h-5 text-primary" />
              <h2 className="font-medium">{t('selectDate')}</h2>
            </div>

            {/* Language toggle — sits alongside the date heading */}
            <div className="flex border border-gray-200 rounded-md text-xs">
              <button
                type="button"
                onClick={() => setLanguage('vi')}
                className={`py-1 px-2.5 rounded-md transition ${
                  language === 'vi'
                    ? 'bg-primary text-white'
                    : 'hover:bg-gray-100 text-gray-600'
                }`}
              >
                VI
              </button>
              <button
                type="button"
                onClick={() => setLanguage('en')}
                className={`py-1 px-2.5 rounded-md transition ${
                  language === 'en'
                    ? 'bg-primary text-white'
                    : 'hover:bg-gray-100 text-gray-600'
                }`}
              >
                EN
              </button>
            </div>
          </div>
          <div className="border rounded-lg p-3 bg-gray-50">
            <DayPicker
              mode="single"
              selected={selectedDate}
              onSelect={(date) => { setSelectedDate(date); setSelectedTime(''); }}
              disabled={disabledDays}
              className="mx-auto"
            />
          </div>
        </div>

        {/* Time Slot Selection */}
        {selectedDate && availableTimeSlots.length > 0 && (
          <div>
            <div className="flex items-center gap-2 mb-3">
              <Clock className="w-5 h-5 text-primary" />
              <h2 className="font-medium">{t('selectTime')}</h2>
            </div>

            {/* Override note — e.g. "Nghỉ lễ 30/4" or "Thay đổi giờ" from server */}
            {overrideNote && (
              <div className="mb-3 p-3 bg-amber-50 border border-amber-200 rounded-lg">
                <p className="text-sm text-amber-800">{overrideNote}</p>
              </div>
            )}

            {/* Time Slots */}
            <div>
              {todayHours && (
                <div className="text-sm text-gray-600 mb-2">{todayHours.open} – {todayHours.close}</div>
              )}
              <div className="grid grid-cols-3 gap-2">
                {availableTimeSlots.map((time) => (
                  <button
                    key={time}
                    type="button"
                    onClick={() => setSelectedTime(time)}
                    // Original: 'bg-blue-600 text-white border-blue-600' : 'bg-white hover:bg-gray-50 border-gray-200'
                    className={`py-2 px-3 rounded-lg border text-sm transition ${
                      selectedTime === time
                        ? 'bg-primary text-white border-primary'
                        : 'bg-white hover:bg-gray-50 border-gray-200'
                    }`}
                  >
                    {time}
                  </button>
                ))}
              </div>
            </div>
          </div>
        )}

        {/* Patient Information Form */}
        {/* Original: section icon was <User>, same as name field — changed to ClipboardList */}
        <div>
          <div className="flex items-center gap-2 mb-3">
            {/* Original: text-blue-600 */}
            <ClipboardList className="w-5 h-5 text-primary" />
              <h2 className="font-medium">{t('patientInfo')}</h2>
          </div>

          <div className="space-y-4">
            {/* Name */}
            <div>
              <label className="block text-sm text-gray-700 mb-1.5">
                <div className="flex items-center gap-2">
                  <User className="w-4 h-4" />
                  {t('name')}
                </div>
              </label>
              <input
                type="text"
                required
                value={formData.name}
                onChange={(e) => setFormData({ ...formData, name: e.target.value })}
                onInvalid={(e) => (e.target as HTMLInputElement).setCustomValidity(t('validationRequired'))}
                onInput={(e) => (e.target as HTMLInputElement).setCustomValidity('')}
                className="w-full px-4 py-2.5 border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-primary-focus"
                placeholder={t('name')}
              />
            </div>

            {/* Phone — optional */}
            <div>
              <label className="block text-sm text-gray-700 mb-1.5">
                <div className="flex items-center gap-2">
                  <Phone className="w-4 h-4" />
                  {t('phone')}
                </div>
              </label>
              <input
                type="tel"
                value={formData.phone}
                onChange={(e) => setFormData({ ...formData, phone: e.target.value })}
                onFocus={requestPhoneOnce}
                inputMode="tel"
                autoComplete="tel"
                aria-invalid={showPhoneWarning}
                className="w-full px-4 py-2.5 border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-primary-focus"
                placeholder={t('phoneHint')}
              />
              {showPhoneWarning && (
                <p className="mt-1 text-xs text-amber-700">{t('validationPhoneSoft')}</p>
              )}
            </div>

            {/* Address — optional */}
            <div>
              <label className="block text-sm text-gray-700 mb-1.5">
                <div className="flex items-center gap-2">
                  <MapPin className="w-4 h-4" />
                  {t('address')}
                </div>
              </label>
              <input
                type="text"
                value={formData.address}
                onChange={(e) => setFormData({ ...formData, address: e.target.value })}
                className="w-full px-4 py-2.5 border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-primary-focus"
                placeholder={t('address')}
              />
            </div>

            {/* Symptoms — required: reason for visit */}
            <div>
              <label className="block text-sm text-gray-700 mb-1.5">
                <div className="flex items-center gap-2">
                  <FileText className="w-4 h-4" />
                  {t('symptoms')}
                </div>
              </label>
              <textarea
                required
                value={formData.symptoms}
                onChange={(e) => setFormData({ ...formData, symptoms: e.target.value })}
                onInvalid={(e) => (e.target as HTMLTextAreaElement).setCustomValidity(t('validationRequiredTextarea'))}
                onInput={(e) => (e.target as HTMLTextAreaElement).setCustomValidity('')}
                className="w-full px-4 py-2.5 border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-primary-focus min-h-[80px]"
                placeholder={t('symptoms')}
              />
            </div>

            {/* Additional Help */}
            <div>
              <label className="block text-sm text-gray-700 mb-1.5">
                <div className="flex items-center gap-2">
                  <MessageSquareText className="w-4 h-4" />
                  {t('additionalHelp')}
                </div>
              </label>
              <textarea
                value={formData.additionalHelp}
                onChange={(e) => setFormData({ ...formData, additionalHelp: e.target.value })}
                // Original: focus:ring-blue-500
                className="w-full px-4 py-2.5 border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-primary-focus min-h-[80px]"
                placeholder={t('additionalHelpPlaceholder')}
              />
            </div>
          </div>
        </div>

        {/* Submit Button */}
        {/* Original: className="w-full bg-blue-600 text-white py-3.5 rounded-lg hover:bg-blue-700 transition disabled:bg-gray-300 disabled:cursor-not-allowed" */}
        <button
          type="submit"
          disabled={!selectedDate || !selectedTime }
          className="w-full bg-primary text-white py-3.5 rounded-lg hover:bg-primary-gradient transition disabled:bg-gray-300 disabled:cursor-not-allowed"
        >
          {t('submit')}
        </button>
      </form>
    </div>
  );
}

export default AppointmentPage;
