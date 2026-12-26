import { createContext, useContext } from 'react';
import type { SiteInfo } from './types';

export const SiteContext = createContext<readonly SiteInfo[]>([]);
export const useSites = () => useContext(SiteContext);
