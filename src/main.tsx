import { StrictMode, lazy, Suspense } from "react";
import { createRoot } from "react-dom/client";
import "./index.css";
import { initLibrary } from "./app/library";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { AppErrorPage } from "./components/LibraryPage";
import { Routes } from "./components/Routes";
import { Toaster } from "./components/ui/Toast";

const GalleryRoot = window.location.hash.startsWith("#gallery-charts")
  ? lazy(() => import("./widgets/charts/gallery/ChartGallery"))
  : lazy(() => import("./widgets/charts/Gallery"));
const isGallery = import.meta.env.DEV && window.location.hash.startsWith("#gallery");

if (!isGallery) {
  // Asked before React mounts; a failure shows once the route asks again.
  void initLibrary().catch(() => undefined);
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
        <Toaster />
      </ErrorBoundary>
    )}
  </StrictMode>,
);
