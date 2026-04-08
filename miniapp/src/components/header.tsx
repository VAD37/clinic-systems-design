import { To, useLocation, useNavigate } from "react-router-dom";
import { useRouteHandle } from "@/hooks";
import { BackIcon } from "./icons/back";
import { getConfig } from "@/utils/miscellaneous";
import { TEXT_HEADER_GREETING } from "@/text";

// REMOVED: template header features
// import { useAtomValue } from "jotai";
// import { customTitleState, userState } from "@/state";
// import HeaderShieldIcon from "./icons/header-shield";
// function ProfileHeader() { ... } — profile page header with avatar
// function CustomTitle() { ... } — dynamic title from atom

export default function Header() {
  const navigate = useNavigate();
  const location = useLocation();
  const [handle, match] = useRouteHandle();

  const showMainHeader = !handle?.back;
  const showBack = location.key !== "default" && handle?.back !== false;

  return (
    <header
      className={`flex-none w-full min-h-12 pr-[90px] px-4 pt-st pb-2 space-x-2 ${showMainHeader ? "" : "bg-white"}`}
    >
      <div className="flex items-center min-h-12">
        {showMainHeader ? (
          <>
            {/* Original: had gradient background div + HeaderShieldIcon + ProfileHeader */}
            <div className="relative z-10">
              <div className="flex items-center text-primary space-x-1.5">
                <h1 className="text-xl font-bold">
                  {getConfig((c) => c.app.title)}
                </h1>
                <span>|</span>
                <span className="text-base">{TEXT_HEADER_GREETING}</span>
              </div>
            </div>
          </>
        ) : (
          <>
            {showBack && (
              <div
                className="py-1 px-2 cursor-pointer"
                onClick={() =>
                  navigate(-1 as To, {
                    viewTransition: true,
                  })
                }
              >
                <BackIcon />
              </div>
            )}
            <div className="text-xl font-medium truncate">
              {handle.title}
            </div>
          </>
        )}
      </div>
    </header>
  );
}
