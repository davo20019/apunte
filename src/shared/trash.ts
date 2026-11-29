// Recently deleted: a deleted note can be read and restored for this long, then it is erased.
// Shared by the server, which lists and erases, and the web app, which shows the days left.

export const TRASH_DAYS = 30;
export const TRASH_MS = TRASH_DAYS * 24 * 60 * 60 * 1000;
