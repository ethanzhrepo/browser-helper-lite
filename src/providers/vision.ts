import { APICallError, RetryError } from 'ai';
export { seesImages, visionModeFor, type VisionMode } from '../shared/vision';

/** The provider refused a request because of the image in it. */
export function rejectsImages(error: unknown): boolean {
  const cause = RetryError.isInstance(error) ? error.lastError : error;
  if (!APICallError.isInstance(cause)) return false;
  const status = cause.statusCode ?? 0;
  return [400, 404, 415, 422, 501].includes(status) && /image|vision|multi-?modal|content.?type|unsupported content/i.test(`${cause.message} ${cause.responseBody ?? ''}`);
}
