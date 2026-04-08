import Layout from "@/components/layout";
import HomePage from "@/pages/home";
import { createBrowserRouter } from "react-router-dom";
import NotFound from "./pages/404";
import { ErrorBoundary } from "./components/error-boundary";
import AppointmentPage from "./pages/appointment";
import { APPOINTMENT_ROUTE_TITLE } from "@/text";

// REMOVED: template page imports
// import ServicesPage from "./pages/services";
// import CategoriesPage from "./pages/categories";
// import ExplorePage from "./pages/explore";
// import ServiceDetailPage from "./pages/detail/service";
// import BookingPage from "./pages/booking";
// import ScheduleHistoryPage from "./pages/schedule/history";
// import ScheduleDetailPage from "./pages/schedule/detail";
// import ProfilePage from "./pages/profile";
// import InvoicesPage from "./pages/invoices";
// import AskPage from "./pages/ask";
// import FeedbackPage from "./pages/feedback";
// import SearchResultPage from "./pages/search";
// import DepartmentDetailPage from "./pages/detail/department";
// import NewsPage from "./pages/news";

const router = createBrowserRouter(
  [
    {
      path: "/",
      element: <Layout />,
      children: [
        {
          path: "/",
          element: <HomePage />,
        },
        {
          path: "/appointment",
          element: <AppointmentPage />,
          handle: {
            back: true,
            title: APPOINTMENT_ROUTE_TITLE,
          },
        },
        {
          path: "*",
          element: <NotFound />,
        },
      ],
      ErrorBoundary,
    },
  ],
  { basename: getBasePath() }
);

export function getBasePath() {
  const urlParams = new URLSearchParams(window.location.search);
  const appEnv = urlParams.get("env");

  if (
    import.meta.env.PROD ||
    appEnv === "TESTING_LOCAL" ||
    appEnv === "TESTING" ||
    appEnv === "DEVELOPMENT"
  ) {
    return `/zapps/${window.APP_ID}`;
  }

  return window.BASE_PATH || "";
}

export default router;
