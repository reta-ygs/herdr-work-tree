export class HctError extends Error {
  constructor(message, exitCode = 1) {
    super(message);
    this.exitCode = exitCode;
  }
}

export const usageError = message => new HctError(message, 2);
export const notFound = message => new HctError(message, 3);
