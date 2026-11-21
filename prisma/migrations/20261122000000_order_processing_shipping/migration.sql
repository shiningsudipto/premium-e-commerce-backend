-- Order statuses: PROCESSING (confirmed, being prepared) and SHIPPING (every shipment is with
-- the courier). Additive: existing orders keep their status.
ALTER TYPE "OrderStatus" ADD VALUE IF NOT EXISTS 'PROCESSING' AFTER 'PAID';
ALTER TYPE "OrderStatus" ADD VALUE IF NOT EXISTS 'SHIPPING' AFTER 'FULFILLED';
