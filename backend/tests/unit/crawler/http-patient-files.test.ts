import { describe, it, expect, vi } from "vitest";
import { config } from "../../../src/shared/config";
import {
  syncPatientFilesHttp,
  type HttpPatientFilesDeps,
  type StoredPatientFileRow,
} from "../../../src/services/crawler/http-patient-files";
import type {
  CrawlerPatientProfile,
  CrawlerFileAttachment,
  VietmisPatientFileInsert,
} from "../../../src/shared/schema";
import type { StoredPatientImageState } from "../../../src/services/crawler/patient-image-sync";

const CODE = "BN990000001";
const CLIENT_ID = "client-uuid-1";

function file(over: Partial<CrawlerFileAttachment> = {}): CrawlerFileAttachment {
  return {
    date: "01/01/2026",
    title: "Xquang",
    group: "Chẩn đoán hình ảnh",
    note: "",
    downloadPath: "/Pages/Download.aspx?f=tok1&open=1",
    fileType: "pdf",
    ...over,
  };
}

function profile(over: Partial<CrawlerPatientProfile> = {}): CrawlerPatientProfile {
  return {
    patientCode: CODE,
    name: "Test",
    ageBirthRaw: "",
    genderRaw: "",
    phoneRaw: "",
    phoneNormalized: null,
    address: "",
    job: "",
    notes: "",
    imageUrl: "https://clinic.example/img/BN990000001.jpg",
    attachedFiles: [],
    exams: [],
    qualityIssues: [],
    createdDateRaw: "",
    lastExamDateRaw: "",
    ...over,
  };
}

function makeDeps(over: Partial<HttpPatientFilesDeps> = {}): {
  deps: HttpPatientFilesDeps;
  fetchAsset: ReturnType<typeof vi.fn>;
  uploadBuffer: ReturnType<typeof vi.fn>;
  updatePatientImage: ReturnType<typeof vi.fn>;
  upsertPatientFile: ReturnType<typeof vi.fn>;
} {
  const fetchAsset = vi.fn(async () => Buffer.from("BYTES"));
  const uploadBuffer = vi.fn(async (_b: Buffer, key: string) => `https://minio.test/${key}`);
  const updatePatientImage = vi.fn(async () => {});
  const upsertPatientFile = vi.fn(async (_r: VietmisPatientFileInsert) => {});

  const deps: HttpPatientFilesDeps = {
    fetchAsset,
    getImageInfo: async (): Promise<StoredPatientImageState | null> => null,
    getFileSourceUrls: async (): Promise<StoredPatientFileRow[]> => [],
    uploadBuffer,
    updatePatientImage,
    upsertPatientFile,
    makeThumbnail: async () => Buffer.from("THUMB"),
    uploadProfilePhoto: async () => [{ url: "noco://a" }],
    setProfilePhoto: async () => {},
    ...over,
  };
  return { deps, fetchAsset, uploadBuffer, updatePatientImage, upsertPatientFile };
}

describe("syncPatientFilesHttp", () => {
  it("downloads + uploads image and files when nothing is stored", async () => {
    const { deps, fetchAsset, uploadBuffer, updatePatientImage, upsertPatientFile } = makeDeps();
    await syncPatientFilesHttp(deps, profile({ attachedFiles: [file()] }), CODE, CLIENT_ID);

    // image + 1 file fetched
    expect(fetchAsset).toHaveBeenCalledTimes(2);
    // image upload uses image/jpeg content-type
    expect(uploadBuffer).toHaveBeenCalledWith(expect.any(Buffer), expect.stringContaining(`patients/${CODE}/`), "image/jpeg");
    expect(updatePatientImage).toHaveBeenCalledTimes(1);

    const row = upsertPatientFile.mock.calls[0][0] as VietmisPatientFileInsert;
    expect(row.upload_status).toBe("uploaded");
    expect(row.minio_key).toContain(`patients/${CODE}/files/`);
    expect(row.file_type).toBe("pdf");
  });

  it("strips &open= from the GET url but stores the un-stripped source_url", async () => {
    const { deps, fetchAsset, upsertPatientFile } = makeDeps();
    await syncPatientFilesHttp(deps, profile({ imageUrl: "", attachedFiles: [file()] }), CODE, CLIENT_ID);

    const fetchedUrl = fetchAsset.mock.calls[0][0] as string;
    expect(fetchedUrl).toBe(config.vietmis.baseUrl + "/Pages/Download.aspx?f=tok1");
    expect(fetchedUrl).not.toContain("open=");

    const row = upsertPatientFile.mock.calls[0][0] as VietmisPatientFileInsert;
    // stored source_url keeps the original (un-stripped) path for change-detection parity
    expect(row.source_url).toBe(config.vietmis.baseUrl + "/Pages/Download.aspx?f=tok1&open=1");
  });

  it("skips the image when unchanged and already in MinIO", async () => {
    const stored: StoredPatientImageState = {
      image_url_vietmis: "https://clinic.example/img/BN990000001.jpg",
      image_minio_key: "patients/BN990000001/old.jpg",
      profile_photo: '[{"url":"noco://x"}]',
    };
    const { deps, fetchAsset, uploadBuffer } = makeDeps({ getImageInfo: async () => stored });
    await syncPatientFilesHttp(deps, profile(), CODE, CLIENT_ID);

    expect(fetchAsset).not.toHaveBeenCalled();
    expect(uploadBuffer).not.toHaveBeenCalled();
  });

  it("skips a file when the stored source_url matches and MinIO key exists", async () => {
    const f = file();
    const stored: StoredPatientFileRow = {
      title: f.title,
      file_date_raw: f.date,
      source_url: config.vietmis.baseUrl + f.downloadPath,
      minio_key: "patients/BN990000001/files/old.pdf",
    };
    const { deps, fetchAsset, upsertPatientFile } = makeDeps({
      getFileSourceUrls: async () => [stored],
    });
    await syncPatientFilesHttp(deps, profile({ imageUrl: "", attachedFiles: [f] }), CODE, CLIENT_ID);

    expect(fetchAsset).not.toHaveBeenCalled();
    expect(upsertPatientFile).not.toHaveBeenCalled();
  });

  it("records a failed placeholder row when a file download throws, and keeps going", async () => {
    const fetchAsset = vi
      .fn()
      .mockRejectedValueOnce(new Error("boom")) // first file fails
      .mockResolvedValueOnce(Buffer.from("OK")); // second file ok
    const upsertPatientFile = vi.fn(async () => {});
    const { deps } = makeDeps({ fetchAsset, upsertPatientFile });

    await syncPatientFilesHttp(
      deps,
      profile({
        imageUrl: "",
        attachedFiles: [file({ title: "A", downloadPath: "/d?f=a&open=1" }), file({ title: "B", downloadPath: "/d?f=b&open=1" })],
      }),
      CODE,
      CLIENT_ID,
    );

    expect(upsertPatientFile).toHaveBeenCalledTimes(2);
    const first = upsertPatientFile.mock.calls[0][0] as VietmisPatientFileInsert;
    const second = upsertPatientFile.mock.calls[1][0] as VietmisPatientFileInsert;
    expect(first.upload_status).toBe("failed");
    expect(first.minio_key).toBeNull();
    expect(second.upload_status).toBe("uploaded");
  });

  it("does not fail the patient when the thumbnail/profile-photo step throws", async () => {
    const { deps, updatePatientImage } = makeDeps({
      uploadProfilePhoto: async () => {
        throw new Error("noco down");
      },
    });
    await expect(syncPatientFilesHttp(deps, profile(), CODE, CLIENT_ID)).resolves.toBeUndefined();
    // image itself still recorded despite the thumbnail failure
    expect(updatePatientImage).toHaveBeenCalledTimes(1);
  });
});
