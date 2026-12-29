import ReactDOM from "react-dom/client";
import { BrowserRouter } from "react-router-dom";
import App from "./App";
import { llpStagingEnabled } from "api/llpStaging";

if (!llpStagingEnabled) {
  const icons = document.createElement("script");
  icons.src = "https://kit.fontawesome.com/42d5adcbca.js";
  icons.crossOrigin = "anonymous";
  document.head.appendChild(icons);
}

const rootElement = document.getElementById("root");

if (!rootElement) {
  throw new Error("Failed to find the root element");
}

const root = ReactDOM.createRoot(rootElement);
root.render(
  <BrowserRouter>
    <App />
  </BrowserRouter>
);
