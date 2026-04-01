export type StoredPatientImageState = {
  image_url_vietmis: string | null;
  image_minio_key: string | null;
  profile_photo: string | null;
};

/**
 * clients.profile_photo stores NocoDB attachment JSON as TEXT.
 * Treat empty/placeholder values as missing so crawler can backfill profile images.
 */
export function hasProfilePhotoAttachment(profilePhoto: string | null): boolean {
  if (!profilePhoto) {
    return false;
  }

  const raw = profilePhoto.trim();
  if (!raw || raw === "[]" || raw === "null") {
    return false;
  }

  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return parsed.length > 0;
    }
    return parsed !== null;
  } catch {
    // Legacy rows may contain a non-JSON value; treat as present to avoid churn.
    return true;
  }
}

export function shouldUploadPatientImage(
  stored: StoredPatientImageState | null,
  currentImageUrl: string,
): boolean {
  if (!stored) {
    return true;
  }

  return (
    !stored.image_minio_key
    || stored.image_url_vietmis !== currentImageUrl
    || !hasProfilePhotoAttachment(stored.profile_photo)
  );
}
