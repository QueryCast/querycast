// Env-overridable e2e server ports so multiple checkouts can run e2e concurrently; OIDC/google control/issuer use adjacent ports.
export const appPort = Number(process.env.PW_PORT ?? 5173);
export const serverPort = Number(process.env.PW_SERVER_PORT ?? 8099);
export const googleServerPort = Number(process.env.PW_GOOGLE_SERVER_PORT ?? serverPort + 10);
export const googleControlPort = googleServerPort + 1;
export const googleIssuerPort = googleServerPort + 2;
