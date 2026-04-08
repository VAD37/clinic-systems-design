import { atom } from "jotai";
import { atomWithRefresh } from "jotai/utils";
import { getUserInfo } from "zmp-sdk";
import { NotifiableError } from "./utils/errors";
import { fetchClinicConfig } from "./utils/api";

// REMOVED: template imports
// import { atomFamily, atomWithDefault, atomWithLazy, atomWithReset, loadable } from "jotai/utils";
// import { Article, AvailableTimeSlots, Booking, Department, DepartmentGroup, Doctor, Feedback, Inquiry, Invoice, Service, SymptomDescription, TimeSlot } from "./types";
// import { mock7DaysTimeSlots, mockDoctors, mockBookings, mockServices, mockInvoices, mockArticles, mockDepartments, mockDepartmentGroups, mockSymptoms, mockFeedbackCategories } from "./utils/mock";
// import { toLowerCaseNonAccentVietnamese, wait } from "./utils/miscellaneous";

// REMOVED: template listing atoms
// export const servicesState = atom<Promise<Service[]>>(mockServices);
// export const doctorsState = atom<Promise<Doctor[]>>(mockDoctors);
// export const availableTimeSlotsState = atom<Promise<AvailableTimeSlots[]>>(mock7DaysTimeSlots);
// export const articlesState = atom<Promise<Article[]>>(mockArticles);
// export const departmentGroupsState = atom<Promise<DepartmentGroup[]>>(mockDepartmentGroups);
// export const departmentsState = atom<Promise<Department[]>>(mockDepartments);
// export const schedulesState = atom<Promise<Booking[]>>(mockBookings);
// export const invoicesState = atom<Promise<Invoice[]>>(mockInvoices);
// export const symptomsState = atom<Promise<string[]>>(mockSymptoms);
// export const feedbackCategoriesState = atom<Promise<string[]>>(mockFeedbackCategories);

// REMOVED: template detail atoms (atomFamily)
// export const serviceByIdState = atomFamily(...)
// export const departmentByIdState = atomFamily(...)
// export const scheduleByIdState = atomFamily(...)
// export const newsByIdState = atomFamily(...)

// REMOVED: template computed atoms
// export const departmentHierarchyState = atom(...)
// export const searchResultState = atomFamily(...)

/**
 * User — Zalo identity (needed for phone number flow later)
 */
export const userState = atomWithRefresh(() => {
  return getUserInfo({
    avatarType: "normal",
  }).catch(() => {
    throw new NotifiableError(
      "Vui lòng cho phép truy cập tên và ảnh đại diện!"
    );
  });
});

// REMOVED: template form atoms
// export const symptomFormState = atomWithReset<SymptomDescription>({...});
// export const bookingFormState = atomWithReset<{...}>({...});
// export const askFormState = atomWithReset<Inquiry>({...});
// export const feedbackFormState = atomWithReset<Feedback>({...});

/**
 * Miscellaneous
 */
export const customTitleState = atom("");

/**
 * Clinic config — working hours and holiday overrides.
 * Loaded once on app start; falls back to defaults if the server is unreachable.
 */
export const clinicConfigState = atom(() => fetchClinicConfig());
