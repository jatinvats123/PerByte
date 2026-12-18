import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { createBrowserRouter, Link, RouterProvider } from "react-router";
import "./styles.css";
import { Layout, Page } from "./components/Layout.tsx";
import { Landing } from "./routes/Landing.tsx";

function NotFound() {
  return (
    <Page title="Page not found" width="narrow">
      <Link to="/" className="text-accent underline-offset-4 hover:underline">Back to the home page</Link>
    </Page>
  );
}

const router = createBrowserRouter([
  {
    element: <Layout />,
    children: [
      { path: "/", element: <Landing /> },
      // App screens load on demand; the landing page ships in the first bundle.
      { path: "/share", lazy: async () => ({ Component: (await import("./routes/Share.tsx")).Share }) },
      { path: "/live", lazy: async () => ({ Component: (await import("./routes/Live.tsx")).Live }) },
      { path: "/network", lazy: async () => ({ Component: (await import("./routes/Network.tsx")).Network }) },
      { path: "/localview", lazy: async () => ({ Component: (await import("./routes/LocalView.tsx")).LocalView }) },
      { path: "/buyers", lazy: async () => ({ Component: (await import("./routes/Buyers.tsx")).Buyers }) },
      { path: "/buyers/apply", lazy: async () => ({ Component: (await import("./routes/Apply.tsx")).Apply }) },
      { path: "/buyer", lazy: async () => ({ Component: (await import("./routes/BuyerConsole.tsx")).BuyerConsole }) },
      { path: "/admin", lazy: async () => ({ Component: (await import("./routes/Admin.tsx")).Admin }) },
      { path: "*", element: <NotFound /> },
    ],
  },
]);

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <RouterProvider router={router} />
  </StrictMode>,
);
