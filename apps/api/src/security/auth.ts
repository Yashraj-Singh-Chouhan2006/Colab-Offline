import crypto from 'node:crypto';
import { SignJWT, jwtVerify } from 'jose';
import {
  AuthenticatedUser,
  FileId,
  ProjectId,
  UserId,
  WorkspaceRole,
} from '@offlinemesh/contracts';

export interface AccessTokenClaims extends AuthenticatedUser {
  tokenVersion: number;
}

export interface RoomTokenClaims {
  userId: UserId;
  projectId: ProjectId;
  fileId: FileId;
  documentName: string;
  role: WorkspaceRole;
  tokenVersion: number;
}

function getSecretKey(secret: string): Uint8Array {
  return new TextEncoder().encode(secret);
}

export async function hashPassword(password: string): Promise<string> {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = await new Promise<Buffer>((resolve, reject) => {
    crypto.scrypt(password, salt, 64, (err, buf) => {
      if (err) reject(err);
      else resolve(buf);
    });
  });
  return `${salt}:${derived.toString('hex')}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parts = stored.split(':');
  if (parts.length !== 2) return false;
  const [salt, hashHex] = parts;
  const expected = Buffer.from(hashHex, 'hex');
  const actual = await new Promise<Buffer>((resolve, reject) => {
    crypto.scrypt(password, salt, 64, (err, buf) => {
      if (err) reject(err);
      else resolve(buf);
    });
  });
  if (expected.length !== actual.length) return false;
  return crypto.timingSafeEqual(expected, actual);
}

export function generateRefreshToken(): string {
  return crypto.randomBytes(48).toString('base64url');
}

export function hashToken(raw: string): string {
  return crypto.createHash('sha256').update(raw).digest('hex');
}

export async function signAccessToken(
  claims: AccessTokenClaims,
  secret: string,
  expiresInSeconds = 900,
): Promise<string> {
  return new SignJWT({
    email: claims.email,
    displayName: claims.displayName,
    tokenVersion: claims.tokenVersion,
  })
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(claims.userId)
    .setIssuedAt()
    .setExpirationTime(`${expiresInSeconds}s`)
    .sign(getSecretKey(secret));
}

export async function verifyAccessToken(
  token: string,
  secret: string,
): Promise<AccessTokenClaims> {
  const { payload } = await jwtVerify(token, getSecretKey(secret));
  if (!payload.sub || typeof payload.email !== 'string' || typeof payload.displayName !== 'string') {
    throw new Error('Invalid access token claims');
  }
  return {
    userId: payload.sub,
    email: payload.email,
    displayName: payload.displayName,
    tokenVersion: typeof payload.tokenVersion === 'number' ? payload.tokenVersion : 1,
  };
}

export async function signRoomToken(
  claims: RoomTokenClaims,
  secret: string,
  expiresInSeconds = 3600,
): Promise<string> {
  return new SignJWT({
    projectId: claims.projectId,
    fileId: claims.fileId,
    documentName: claims.documentName,
    role: claims.role,
    tokenVersion: claims.tokenVersion,
  })
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(claims.userId)
    .setIssuedAt()
    .setExpirationTime(`${expiresInSeconds}s`)
    .sign(getSecretKey(secret));
}

/**
 * Validates and normalizes relative project paths, preventing path traversal (TRD §10.1).
 */
export function normalizeAndValidatePath(rawPath: string): string {
  if (rawPath.includes('\0')) {
    throw new Error('Invalid path: null byte not allowed');
  }
  const normalized = rawPath
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .replace(/\/+/g, '/')
    .trim();

  if (!normalized || normalized.split('/').some((seg) => seg === '..' || seg === '.')) {
    throw new Error(`Invalid path: traversal or empty segment in "${rawPath}"`);
  }
  return normalized;
}

export function inferLanguageId(path: string): string {
  const ext = path.split('.').pop()?.toLowerCase();
  switch (ext) {
    case 'ts':
    case 'tsx':
      return 'typescript';
    case 'js':
    case 'jsx':
      return 'javascript';
    case 'json':
      return 'json';
    case 'md':
      return 'markdown';
    case 'css':
      return 'css';
    case 'html':
      return 'html';
    default:
      return 'plaintext';
  }
}
