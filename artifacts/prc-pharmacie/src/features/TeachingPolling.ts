import { createContext } from "react";

export const TeachingPolling = createContext(false);

export const SetRevealConnected = createContext<(connected: boolean) => void>(() => {});
