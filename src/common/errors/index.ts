// The NotFound/Validation/Forbidden/Conflict/Unauthorized subclasses were
// removed: nothing ever threw them (services throw Nest's HttpExceptions).
// AppError stays because the exception filter still checks for it, and a new
// domain error can extend it without touching the filter.
export { AppError } from './app-error';
