-- Client Confirmation: Contact Number is optional (Site-Person Name and Material Received stay required).
ALTER TABLE public.otp_client_confirmation ALTER COLUMN contact_number DROP NOT NULL;
