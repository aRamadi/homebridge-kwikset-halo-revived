import {
  AuthenticationDetails,
  CognitoRefreshToken,
  CognitoUser,
  CognitoUserPool,
  CognitoUserSession,
} from 'amazon-cognito-identity-js';
import fs from 'fs';
import { Logger } from 'homebridge';
import * as constants from './const';
import { MfaServer } from './mfa';

type Credentials = {
  idToken: string;
  accessToken: string;
  refreshToken: string;
};

export type ClientOptions = {
  email: string;
  password: string;
  mfaPort: number;
  /** File the login is kept in, so a two-factor code is not needed after each restart. */
  savePath: string;
  /** Only for tests. */
  authEndpoint?: string;
  apiUrl?: string;
};

/** A problem that trying again does not solve, such as a wrong password. */
export class ConfigurationError extends Error {}

const PERMANENT_AUTH_ERRORS = [
  'NotAuthorizedException',
  'UserNotFoundException',
  'UserNotConfirmedException',
  'PasswordResetRequiredException',
];

type SignInResult = { session?: CognitoUserSession; challenge?: string };

const errorCode = (err: any): string => String(err?.code ?? err?.name ?? '');
const errorText = (err: any): string => String(err?.message ?? err);

/** Signs in to Kwikset, keeps the token fresh and sends requests. */
export class KwiksetClient {
  private credentials?: Credentials;
  private refreshTimer?: NodeJS.Timeout;
  private refreshing?: Promise<void>;
  private mfaServer?: MfaServer;
  private stopped = false;

  constructor(private readonly log: Logger, private readonly options: ClientOptions) {}

  /** The current Cognito ID token. */
  readonly getIdToken = () => this.credentials?.idToken;

  /** Throws a ConfigurationError if trying again is no use, or another error if it is. */
  async login() {
    const saved = this.readSaved();
    if (saved) {
      try {
        await this.refreshWith(saved.refreshToken);
      } catch (err) {
        // Without internet the saved login is still good: do not throw it away or ask for a new code.
        if (errorCode(err) !== 'NotAuthorizedException') {
          throw err;
        }
        this.log.warn('The saved Kwikset login is no longer valid, signing in again');
      }
    }
    if (!this.credentials) {
      await this.signIn();
    }
    if (this.stopped) {
      return;
    }
    this.log.info('Logged in!');
    clearInterval(this.refreshTimer);
    this.refreshTimer = setInterval(() => {
      this.refresh().catch((err) => {
        this.log.warn(`Could not renew the Kwikset login, will try again: ${errorText(err)}`);
      });
    }, constants.TOKEN_REFRESH_INTERVAL);
  }

  stop() {
    this.stopped = true;
    clearInterval(this.refreshTimer);
    this.mfaServer?.stop();
  }

  /** Send a request to Kwikset. Throws unless Kwikset answers that it worked. */
  async request(
    path: string,
    method: 'GET' | 'PATCH' = 'GET',
    body?: unknown,
    timeout = constants.REQUEST_TIMEOUT,
  ): Promise<any> {
    const deadline = Date.now() + timeout;
    let response = await this.send(path, method, body, timeout);
    if (response.status === 401) {
      await withTimeout(this.refresh(), Math.max(1, deadline - Date.now()));
      response = await this.send(path, method, body, Math.max(1, deadline - Date.now()));
    }
    if (!response.ok) {
      throw new Error(`Kwikset answered HTTP ${response.status}`);
    }
    return response.json().catch(() => undefined);
  }

  private send(path: string, method: string, body: unknown, timeout: number) {
    return fetch(`${this.options.apiUrl ?? `https://${constants.API_HOST}`}/${path}`, {
      method,
      headers: {
        'User-Agent': constants.API_USER_AGENT,
        Authorization: `Bearer ${this.credentials?.idToken}`,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeout),
    });
  }

  /** Renew the token. Requests that need this at the same time share one renewal. */
  private refresh(): Promise<void> {
    if (!this.refreshing) {
      this.refreshing = this.doRefresh().finally(() => {
        this.refreshing = undefined;
      });
    }
    return this.refreshing;
  }

  private async doRefresh() {
    try {
      await this.refreshWith(this.credentials?.refreshToken ?? '');
    } catch (err) {
      if (errorCode(err) !== 'NotAuthorizedException') {
        throw err;
      }
      // The login has ended. This works by itself if the account does not use two-factor codes.
      const { session } = await this.startSignIn(this.newUser());
      if (!session) {
        throw new Error('the login has ended, restart Homebridge to enter a new two-factor code');
      }
      this.save(session);
    }
  }

  private async refreshWith(refreshToken: string) {
    const session = await withTimeout(
      new Promise<CognitoUserSession>((resolve, reject) => {
        const token = new CognitoRefreshToken({ RefreshToken: refreshToken });
        this.newUser().refreshSession(token, (err, result) => (err ? reject(err) : resolve(result)));
      }),
      constants.AUTH_TIMEOUT,
    );
    this.save(session);
  }

  private newUser() {
    const user = new CognitoUser({
      Username: this.options.email,
      Pool: new CognitoUserPool({
        UserPoolId: constants.COGNITO_USER_POOL_ID,
        ClientId: constants.COGNITO_USER_POOL_CLIENT,
        endpoint: this.options.authEndpoint,
      }),
    });
    user.setAuthenticationFlowType('CUSTOM_AUTH');
    return user;
  }

  /** Check the password. The result has a session, or the challenge that Kwikset wants answered. */
  private startSignIn(user: CognitoUser): Promise<SignInResult> {
    const details = new AuthenticationDetails({
      Username: this.options.email,
      Password: this.options.password,
    });
    return authStep((callbacks) => user.authenticateUser(details, callbacks));
  }

  private async signIn() {
    let user = this.newUser();
    let result: SignInResult;
    try {
      result = await this.startSignIn(user);
    } catch (err) {
      if (PERMANENT_AUTH_ERRORS.includes(errorCode(err))) {
        throw new ConfigurationError(`Kwikset refused the login: ${errorText(err)} Check your email and password.`);
      }
      throw err;
    }
    if (result.session) {
      this.save(result.session);
      return;
    }
    if (result.challenge !== 'CUSTOM_CHALLENGE') {
      throw new ConfigurationError(`Kwikset asks for a sign-in step this plugin does not support: ${result.challenge}`);
    }

    // Open the page first: if that fails, no code is sent for nothing.
    const server = new MfaServer(this.log, this.options.mfaPort);
    this.mfaServer = server;
    try {
      await server.start();
    } catch (err) {
      throw new ConfigurationError(
        `Could not open the page for the two-factor code on port ${this.options.mfaPort}: ${errorText(err)}`,
      );
    }
    try {
      await sendAnswer(user, 'answerType:generateCode,medium:phone,codeType:login');
      this.log.warn(`Kwikset sent a two-factor code to your phone. Enter it at ${server.url}`);

      const session = await server.waitForCode(async (code) => {
        try {
          const answer = await sendAnswer(user, `answerType:verifyCode,medium:phone,codeType:login,code:${code}`);
          if (answer.session) {
            return answer.session;
          }
          this.log.warn('Kwikset did not accept the two-factor code, try again');
        } catch (err) {
          // Kwikset ended this attempt, so the next one needs a new code.
          this.log.warn(`Kwikset did not accept the two-factor code: ${errorText(err)} Sending a new one.`);
          user = this.newUser();
          await this.startSignIn(user);
          await sendAnswer(user, 'answerType:generateCode,medium:phone,codeType:login');
        }
        return undefined;
      });
      if (session) {
        this.save(session);
        this.log.info('Code verified!');
      }
    } finally {
      server.stop();
    }
  }

  private readSaved(): Credentials | undefined {
    try {
      const saved = JSON.parse(fs.readFileSync(this.options.savePath, 'utf8'));
      if (typeof saved?.refreshToken !== 'string' || !saved.refreshToken) {
        return undefined;
      }
      const email = tokenPayload(saved.idToken)?.email;
      if (typeof email === 'string' && email.toLowerCase() !== this.options.email.toLowerCase()) {
        this.log.info('The saved login is for another Kwikset account, signing in again');
        return undefined;
      }
      return saved;
    } catch (err) {
      if (errorCode(err) !== 'ENOENT') {
        this.log.warn('Could not read the saved Kwikset login, signing in again');
      }
      return undefined;
    }
  }

  private save(session: CognitoUserSession) {
    const previous = this.credentials;
    this.credentials = {
      idToken: session.getIdToken().getJwtToken(),
      accessToken: session.getAccessToken().getJwtToken(),
      refreshToken: session.getRefreshToken().getToken(),
    };
    if (previous?.refreshToken === this.credentials.refreshToken) {
      return;
    }
    try {
      // Only the user Homebridge runs as may read it. The mode of an existing file must be changed separately.
      fs.writeFileSync(this.options.savePath, JSON.stringify(this.credentials), { mode: 0o600 });
      fs.chmodSync(this.options.savePath, 0o600);
    } catch (err) {
      this.log.warn(`Could not save the Kwikset login: ${errorText(err)}`);
    }
  }
}

const authStep = (start: (callbacks: any) => void): Promise<SignInResult> =>
  withTimeout(
    new Promise<SignInResult>((resolve, reject) => {
      start({
        onSuccess: (session: CognitoUserSession) => resolve({ session }),
        onFailure: reject,
        customChallenge: () => resolve({ challenge: 'CUSTOM_CHALLENGE' }),
        newPasswordRequired: () => resolve({ challenge: 'NEW_PASSWORD_REQUIRED' }),
        mfaRequired: (name: string) => resolve({ challenge: name }),
        totpRequired: (name: string) => resolve({ challenge: name }),
        mfaSetup: (name: string) => resolve({ challenge: name }),
        selectMFAType: (name: string) => resolve({ challenge: name }),
      });
    }),
    constants.AUTH_TIMEOUT,
  );

const sendAnswer = (user: CognitoUser, answer: string) =>
  authStep((callbacks) => user.sendCustomChallengeAnswer(answer, callbacks));

const withTimeout = <T>(promise: Promise<T>, ms: number): Promise<T> => {
  let timer: NodeJS.Timeout;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('Kwikset did not answer in time')), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
};

/** The contents of a JWT, or undefined if it cannot be read. */
export const tokenPayload = (jwt: unknown): any => {
  try {
    return JSON.parse(Buffer.from(String(jwt).split('.')[1], 'base64').toString());
  } catch {
    return undefined;
  }
};
