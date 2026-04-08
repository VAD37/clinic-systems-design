// REMOVED: template home page components
// import ServiceMenu from './service-menu';
// import QuickActions from './quick-actions';
// import SearchBar from '../search/search-bar';
// import FeaturedServices from './featured-services';
// import RemoteDiagnosis from './remote-diagnosis';
// import HealthNews from './health-news';

import { Button } from "@/components/button";
import { useNavigate } from "react-router-dom";
import { Calendar } from "lucide-react";
import { getConfig } from "@/utils/miscellaneous";
import { TEXT_HOME_SUBTITLE, TEXT_HOME_BOOK_BUTTON } from "@/text";

function HomePage() {
  const navigate = useNavigate();

  return (
    <div className="flex flex-col items-center justify-center flex-1 px-8 space-y-8">
      {/* Clinic info */}
      <div className="text-center space-y-2">
        <Calendar className="w-16 h-16 text-primary mx-auto" />
        <h1 className="text-xl font-bold text-primary">
          {getConfig((c) => c.app.title)}
        </h1>
        <p className="text-sm text-gray-500">{TEXT_HOME_SUBTITLE}</p>
      </div>

      {/* Main booking button */}
      <Button
        className="text-xl h-16"
        onClick={() =>
          navigate("/appointment", { viewTransition: true })
        }
      >
        {TEXT_HOME_BOOK_BUTTON}
      </Button>
    </div>
  );
}

export default HomePage;
