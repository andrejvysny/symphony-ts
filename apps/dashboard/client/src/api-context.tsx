import type { ComponentChildren } from 'preact';
import { createContext } from 'preact';
import { useContext } from 'preact/hooks';
import type { ProjectApi } from './api.js';

/**
 * The project-scoped API client for the CURRENTLY SELECTED project.
 *
 * Every project-scoped component pulls its client from here instead of importing a module-level
 * singleton, so selecting another project re-points all of them at once. The rule that makes that
 * safe: any effect that fetches or opens a stream must list `api.projectId` in its deps.
 */
const ProjectApiContext = createContext<ProjectApi | null>(null);

/**
 * `api` is nullable so the whole shell can sit inside one provider even when no project is selected
 * — the components that actually call `useProjectApi()` are only rendered once one is.
 */
export function ProjectApiProvider(props: { api: ProjectApi | null; children: ComponentChildren }) {
  return (
    <ProjectApiContext.Provider value={props.api}>{props.children}</ProjectApiContext.Provider>
  );
}

/** The selected project's API client. Throws outside a provider — a scoped call without a project. */
export function useProjectApi(): ProjectApi {
  const api = useContext(ProjectApiContext);
  if (!api) throw new Error('useProjectApi() used outside a <ProjectApiProvider>');
  return api;
}
