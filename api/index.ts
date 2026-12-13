import { app, initServerlessApp } from '../server.ts';

// Validate production auth configuration during serverless cold start.
initServerlessApp();

export default app;
