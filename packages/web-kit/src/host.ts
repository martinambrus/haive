import type { ComponentType } from 'react';

export interface HostApi {
  get<T>(path: string): Promise<T>;
  post<T>(path: string, body?: unknown): Promise<T>;
  put<T>(path: string, body?: unknown): Promise<T>;
  patch<T>(path: string, body?: unknown): Promise<T>;
  delete<T>(path: string, body?: unknown): Promise<T>;
}

export interface HostApiError extends Error {
  status: number;
  code?: string;
  issues?: { path?: string; message?: string }[];
  /** The parsed error body, verbatim. Kept so an endpoint can hand the UI
   *  structured detail its message cannot carry — the plan delete's 409 names
   *  the tasks blocking it, and a list of links beats a sentence telling the
   *  user to go find them. Callers that do not need it ignore it. */
  body?: unknown;
}

/** The host's prose renderer, shared without importing the host application. */
export type HostMarkdownView = ComponentType<{
  body: string;
  className?: string;
  enhanced?: boolean;
}>;

export type ModulePageProps = {
  moduleId: string;
  path: string[];
  api: HostApi;
  MarkdownView: HostMarkdownView;
};
export type ModuleDashboardWidgetProps = { moduleId: string; api: HostApi };

export type ModuleTaskTabProps = {
  moduleId: string;
  taskId: string;
  api: HostApi;
  MarkdownView: HostMarkdownView;
};

/** The ./web entry keeps its default page map; task-only modules export an empty map. */
export type ModuleWebExports = {
  default: Readonly<Record<string, ComponentType<ModulePageProps>>>;
  taskTabs?: Readonly<Record<string, ComponentType<ModuleTaskTabProps>>>;
};
