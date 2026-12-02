-- 95: Packaging and Dispatch Transport Mode: the two "By Hand" options (By Hand Maniquip Store,
-- By Hand-Warehouse) become one "By Hand". Same behaviour (Receiving's Copy, optional Bilty).
-- Existing orders keep their stored value; the app treats all three spellings as "By Hand".
DELETE FROM public.otp_dropdown
WHERE category = 'transport_mode' AND value IN ('By Hand Maniquip Store', 'By Hand-Warehouse');
INSERT INTO public.otp_dropdown (category, value) VALUES ('transport_mode', 'By Hand')
ON CONFLICT (category, value) DO NOTHING;
