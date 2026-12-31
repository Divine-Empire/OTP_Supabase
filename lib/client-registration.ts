// The client's Registration Form (Database/116). Shared by the browser (file picker) and the server.
export const REGISTRATION_TYPES: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "application/pdf": "pdf",
}
export const REGISTRATION_MAX_BYTES = 10 * 1024 * 1024 // same as the bucket's file_size_limit

// A New sales client whose form is not uploaded yet: the dashboard count and the Client Master list must agree.
export const registrationPending = (q: any) =>
  q.eq("category", "sales").eq("client_type", "New").is("registration_attachment", null)
