import { StrictMode, lazy, Suspense } from "react";
import { createRoot } from "react-dom/client";
import "./index.css";
import { kickOffEarlyBoot, prepareLibrary } from "./app/earlyStart";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { AppErrorPage } from "./components/LibraryPage";
import { Routes } from "./components/Routes";
import { ensureEngine } from "./data/actions";

const GalleryRoot = window.location.hash.startsWith("#gallery-charts")
  ? lazy(() => import("./widgets/charts/gallery/ChartGallery"))
  : lazy(() => import("./widgets/charts/Gallery"));
const isGallery = import.meta.env.DEV && window.location.hash.startsWith("#gallery");

if (!isGallery) {
  kickOffEarlyBoot({
    pathname: window.location.pathname,
    prepareLibrary,
    startEngine: ensureEngine,
  });
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    {isGallery ? (
      <Suspense fallback={null}>
        <GalleryRoot />
      </Suspense>
    ) : (
      <ErrorBoundary fallback={() => <AppErrorPage />}>
        <Routes />
      </ErrorBoundary>
    )}
  </StrictMode>,
);
