// Legacy export kept for compatibility with any old imports.
export const API_URL = "https://trackdesk.com/api";

const PROD_API_URL = "https://trackdesk.com/api";
const DEV_API_URL = "http://localhost:3003/api";

const resolvedApiUrl = process.env.NEXT_PUBLIC_API_URL
  ? process.env.NEXT_PUBLIC_API_URL
  : process.env.NODE_ENV === "production"
    ? PROD_API_URL
    : DEV_API_URL;

// Configuration object
export const config = {
  apiUrl: resolvedApiUrl,
  appName: "Trackdesk",
  version: "1.0.0",
  environment: process.env.NODE_ENV || "development",
};

// Authentication configuration
export const authConfig = {
  cookieNames: {
    accessToken: "accessToken",
    userData: "userData",
  },
  tokenExpiry: 7 * 24 * 60 * 60 * 1000, // 7 days in milliseconds
  refreshThreshold: 24 * 60 * 60 * 1000, // 1 day in milliseconds
};
