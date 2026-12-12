import { GalleryError } from './config.ts';

export class ReviewError extends GalleryError {
  readonly status: number;

  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}
