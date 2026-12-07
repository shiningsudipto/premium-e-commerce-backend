import { currentTenantId, prisma } from "../lib/prisma.js";

// The customer emails the store sends, in English and Bangla (spec §5.13, §9.6). They're only
// starting points: staff edit them in admin → Notifications, and ensureEmailTemplates() never
// overwrites a template that already exists, so running it again is safe. A shopper gets the
// template in their language (order, cart or sign-up locale) and English when there's none.
//
// Variables come from src/jobs/subscribers.ts and auth.service.ts; {{storeName}} is always set.

export type EmailTemplate = { key: string; locale: string; subject: string; html: string; text: string };

const wrap = (body: string) =>
  `<div style="font-family:system-ui,sans-serif;max-width:560px;margin:auto;color:#111">${body}<p style="color:#666;font-size:12px">{{storeName}}</p></div>`;

const english: Array<Omit<EmailTemplate, "locale">> = [
  {
    key: "account.welcome",
    subject: "Welcome to {{storeName}}",
    html: wrap("<h1>Welcome{{#if firstName}}, {{firstName}}{{/if}}!</h1><p>Your account is ready.</p>"),
    text: "Welcome{{#if firstName}}, {{firstName}}{{/if}}! Your {{storeName}} account is ready.",
  },
  {
    key: "account.password_reset",
    subject: "Reset your {{storeName}} password",
    html: wrap(
      '<p>Hi {{firstName}},</p><p><a href="{{resetUrl}}">Choose a new password</a>. The link expires in an hour.</p><p>If you didn\'t ask for this, ignore this email.</p>',
    ),
    text: "Choose a new password: {{resetUrl}}\nThe link expires in an hour. If you didn't ask for this, ignore this email.",
  },
  {
    key: "order.confirmation",
    subject: "Order {{orderNumber}} confirmed",
    html: wrap(
      "<h1>Thanks for your order</h1><p>Order <strong>{{orderNumber}}</strong></p><table>{{#each lines}}<tr><td>{{quantity}} × {{title}} {{variantTitle}}</td><td>{{money totalMinor ../currency}}</td></tr>{{/each}}</table><p>Shipping: {{money shippingMinor currency}}<br>Total: <strong>{{money totalMinor currency}}</strong></p>{{#if paymentInstructions}}<p>{{paymentInstructions}}</p>{{/if}}",
    ),
    text: "Thanks for your order {{orderNumber}}.\n{{#each lines}}{{quantity}} x {{title}} {{variantTitle}}\n{{/each}}Total: {{money totalMinor currency}}\n{{paymentInstructions}}",
  },
  {
    key: "order.shipped",
    subject: "Order {{orderNumber}} is on its way",
    html: wrap(
      '<p>Your order {{orderNumber}} has shipped{{#if carrier}} with {{carrier}}{{/if}}.</p>{{#if trackingUrl}}<p><a href="{{trackingUrl}}">Track {{trackingNumber}}</a></p>{{/if}}',
    ),
    text: "Your order {{orderNumber}} has shipped{{#if carrier}} with {{carrier}}{{/if}}. {{#if trackingUrl}}Track: {{trackingUrl}}{{/if}}",
  },
  {
    key: "order.delivered",
    subject: "Order {{orderNumber}} was delivered",
    html: wrap("<p>Your order {{orderNumber}} was delivered. Enjoy!</p>"),
    text: "Your order {{orderNumber}} was delivered. Enjoy!",
  },
  {
    key: "order.cancelled",
    subject: "Order {{orderNumber}} was cancelled",
    html: wrap("<p>Your order {{orderNumber}} was cancelled.{{#if reason}} Reason: {{reason}}{{/if}}</p>"),
    text: "Your order {{orderNumber}} was cancelled.{{#if reason}} Reason: {{reason}}{{/if}}",
  },
  {
    key: "payment.failed",
    subject: "Payment for order {{orderNumber}} didn't go through",
    html: wrap("<p>We couldn't take payment for order {{orderNumber}}. Please try again from your account.</p>"),
    text: "We couldn't take payment for order {{orderNumber}}. Please try again from your account.",
  },
  {
    key: "payment.refunded",
    subject: "Refund for order {{orderNumber}}",
    html: wrap("<p>We've refunded {{money amountMinor currency}} for order {{orderNumber}}.</p>"),
    text: "We've refunded {{money amountMinor currency}} for order {{orderNumber}}.",
  },
  // Phase 2
  {
    key: "cart.abandoned",
    subject: "You left something in your cart",
    html: wrap('<p>You have {{itemCount}} item(s) waiting.</p><p><a href="{{recoverUrl}}">Return to your cart</a></p>'),
    text: "You have {{itemCount}} item(s) waiting: {{recoverUrl}}",
  },
  {
    key: "checkout.abandoned",
    subject: "Finish your order",
    html: wrap('<p>You were almost done. <a href="{{recoverUrl}}">Pick up where you left off</a>.</p>'),
    text: "You were almost done. Pick up where you left off: {{recoverUrl}}",
  },
  {
    key: "affiliate.approved",
    subject: "Welcome to the {{storeName}} affiliate program",
    html: wrap('<p>Hi {{firstName}}, your application was approved. <a href="{{dashboardUrl}}">Open your affiliate dashboard</a> to get your links.</p>'),
    text: "Hi {{firstName}}, your application was approved. Your dashboard: {{dashboardUrl}}",
  },
  {
    key: "affiliate.rejected",
    subject: "Your affiliate application",
    html: wrap("<p>Hi {{firstName}}, we can't accept your application right now.{{#if reason}} {{reason}}{{/if}}</p>"),
    text: "Hi {{firstName}}, we can't accept your application right now.{{#if reason}} {{reason}}{{/if}}",
  },
  {
    key: "review.request",
    subject: "How did we do?",
    html: wrap('<p>Tell other shoppers what you think:</p><ul>{{#each products}}<li><a href="{{reviewUrl}}">{{title}}</a></li>{{/each}}</ul>'),
    text: "Tell other shoppers what you think:\n{{#each products}}{{title}}: {{reviewUrl}}\n{{/each}}",
  },
];

// Bangla (bn): same keys and variables as the English ones above.
const bangla: Array<Omit<EmailTemplate, "locale">> = [
  {
    key: "account.welcome",
    subject: "{{storeName}}-এ স্বাগতম",
    html: wrap("<h1>স্বাগতম{{#if firstName}}, {{firstName}}{{/if}}!</h1><p>আপনার অ্যাকাউন্ট তৈরি হয়ে গেছে।</p>"),
    text: "স্বাগতম{{#if firstName}}, {{firstName}}{{/if}}! আপনার {{storeName}} অ্যাকাউন্ট তৈরি হয়ে গেছে।",
  },
  {
    key: "account.password_reset",
    subject: "আপনার {{storeName}} পাসওয়ার্ড রিসেট করুন",
    html: wrap(
      '<p>প্রিয় {{firstName}},</p><p><a href="{{resetUrl}}">নতুন পাসওয়ার্ড দিন</a>। লিংকটি এক ঘণ্টা পর্যন্ত কাজ করবে।</p><p>আপনি এটি না চেয়ে থাকলে ইমেইলটি উপেক্ষা করুন।</p>',
    ),
    text: "নতুন পাসওয়ার্ড দিন: {{resetUrl}}\nলিংকটি এক ঘণ্টা পর্যন্ত কাজ করবে। আপনি এটি না চেয়ে থাকলে ইমেইলটি উপেক্ষা করুন।",
  },
  {
    key: "order.confirmation",
    subject: "অর্ডার {{orderNumber}} নিশ্চিত হয়েছে",
    html: wrap(
      "<h1>অর্ডারের জন্য ধন্যবাদ</h1><p>অর্ডার <strong>{{orderNumber}}</strong></p><table>{{#each lines}}<tr><td>{{quantity}} × {{title}} {{variantTitle}}</td><td>{{money totalMinor ../currency}}</td></tr>{{/each}}</table><p>ডেলিভারি চার্জ: {{money shippingMinor currency}}<br>সর্বমোট: <strong>{{money totalMinor currency}}</strong></p>{{#if paymentInstructions}}<p>{{paymentInstructions}}</p>{{/if}}",
    ),
    text: "অর্ডার {{orderNumber}}-এর জন্য ধন্যবাদ।\n{{#each lines}}{{quantity}} x {{title}} {{variantTitle}}\n{{/each}}সর্বমোট: {{money totalMinor currency}}\n{{paymentInstructions}}",
  },
  {
    key: "order.shipped",
    subject: "অর্ডার {{orderNumber}} পাঠানো হয়েছে",
    html: wrap(
      '<p>আপনার অর্ডার {{orderNumber}} পাঠানো হয়েছে{{#if carrier}} ({{carrier}}){{/if}}।</p>{{#if trackingUrl}}<p><a href="{{trackingUrl}}">ট্র্যাক করুন: {{trackingNumber}}</a></p>{{/if}}',
    ),
    text: "আপনার অর্ডার {{orderNumber}} পাঠানো হয়েছে{{#if carrier}} ({{carrier}}){{/if}}। {{#if trackingUrl}}ট্র্যাক করুন: {{trackingUrl}}{{/if}}",
  },
  {
    key: "order.delivered",
    subject: "অর্ডার {{orderNumber}} ডেলিভারি হয়েছে",
    html: wrap("<p>আপনার অর্ডার {{orderNumber}} ডেলিভারি হয়েছে। উপভোগ করুন!</p>"),
    text: "আপনার অর্ডার {{orderNumber}} ডেলিভারি হয়েছে। উপভোগ করুন!",
  },
  {
    key: "order.cancelled",
    subject: "অর্ডার {{orderNumber}} বাতিল করা হয়েছে",
    html: wrap("<p>আপনার অর্ডার {{orderNumber}} বাতিল করা হয়েছে।{{#if reason}} কারণ: {{reason}}{{/if}}</p>"),
    text: "আপনার অর্ডার {{orderNumber}} বাতিল করা হয়েছে।{{#if reason}} কারণ: {{reason}}{{/if}}",
  },
  {
    key: "payment.failed",
    subject: "অর্ডার {{orderNumber}}-এর পেমেন্ট সম্পন্ন হয়নি",
    html: wrap("<p>অর্ডার {{orderNumber}}-এর পেমেন্ট নেওয়া যায়নি। অনুগ্রহ করে আপনার অ্যাকাউন্ট থেকে আবার চেষ্টা করুন।</p>"),
    text: "অর্ডার {{orderNumber}}-এর পেমেন্ট নেওয়া যায়নি। অনুগ্রহ করে আপনার অ্যাকাউন্ট থেকে আবার চেষ্টা করুন।",
  },
  {
    key: "payment.refunded",
    subject: "অর্ডার {{orderNumber}}-এর টাকা ফেরত",
    html: wrap("<p>অর্ডার {{orderNumber}}-এর জন্য {{money amountMinor currency}} ফেরত দেওয়া হয়েছে।</p>"),
    text: "অর্ডার {{orderNumber}}-এর জন্য {{money amountMinor currency}} ফেরত দেওয়া হয়েছে।",
  },
  {
    key: "cart.abandoned",
    subject: "আপনার কার্টে কিছু পণ্য রয়ে গেছে",
    html: wrap('<p>আপনার কার্টে {{itemCount}}টি পণ্য অপেক্ষা করছে।</p><p><a href="{{recoverUrl}}">কার্টে ফিরে যান</a></p>'),
    text: "আপনার কার্টে {{itemCount}}টি পণ্য অপেক্ষা করছে: {{recoverUrl}}",
  },
  {
    key: "checkout.abandoned",
    subject: "আপনার অর্ডারটি সম্পন্ন করুন",
    html: wrap('<p>আপনি প্রায় শেষ করে ফেলেছিলেন। <a href="{{recoverUrl}}">যেখানে থেমেছিলেন সেখান থেকে শুরু করুন</a>।</p>'),
    text: "আপনি প্রায় শেষ করে ফেলেছিলেন। যেখানে থেমেছিলেন সেখান থেকে শুরু করুন: {{recoverUrl}}",
  },
  {
    key: "affiliate.approved",
    subject: "{{storeName}} অ্যাফিলিয়েট প্রোগ্রামে স্বাগতম",
    html: wrap('<p>প্রিয় {{firstName}}, আপনার আবেদন অনুমোদিত হয়েছে। লিংক পেতে <a href="{{dashboardUrl}}">আপনার অ্যাফিলিয়েট ড্যাশবোর্ড খুলুন</a>।</p>'),
    text: "প্রিয় {{firstName}}, আপনার আবেদন অনুমোদিত হয়েছে। আপনার ড্যাশবোর্ড: {{dashboardUrl}}",
  },
  {
    key: "affiliate.rejected",
    subject: "আপনার অ্যাফিলিয়েট আবেদন",
    html: wrap("<p>প্রিয় {{firstName}}, এই মুহূর্তে আমরা আপনার আবেদনটি গ্রহণ করতে পারছি না।{{#if reason}} {{reason}}{{/if}}</p>"),
    text: "প্রিয় {{firstName}}, এই মুহূর্তে আমরা আপনার আবেদনটি গ্রহণ করতে পারছি না।{{#if reason}} {{reason}}{{/if}}",
  },
  {
    key: "review.request",
    subject: "আপনার অভিজ্ঞতা কেমন ছিল?",
    html: wrap('<p>অন্য ক্রেতাদের আপনার মতামত জানান:</p><ul>{{#each products}}<li><a href="{{reviewUrl}}">{{title}}</a></li>{{/each}}</ul>'),
    text: "অন্য ক্রেতাদের আপনার মতামত জানান:\n{{#each products}}{{title}}: {{reviewUrl}}\n{{/each}}",
  },
];

// Newsletter double opt-in: sent when someone signs up on the storefront.
const newsletterConfirm = [
  {
    key: "newsletter.confirm",
    locale: "en",
    subject: "Please confirm your subscription to {{storeName}}",
    html: wrap(
      '<p>Thanks for signing up for the {{storeName}} newsletter.</p><p><a href="{{confirmUrl}}">Confirm my subscription</a></p><p style="color:#666;font-size:13px">If you did not sign up, ignore this email and you will not hear from us. <a href="{{unsubscribeUrl}}">Never email me</a>.</p>',
    ),
    text: "Thanks for signing up for the {{storeName}} newsletter. Confirm your subscription: {{confirmUrl}}\nIf you did not sign up, ignore this email.",
  },
  {
    key: "newsletter.confirm",
    locale: "bn",
    subject: "{{storeName}} নিউজলেটারে সাবস্ক্রিপশন নিশ্চিত করুন",
    html: wrap(
      '<p>{{storeName}} নিউজলেটারে সাইন আপ করার জন্য ধন্যবাদ।</p><p><a href="{{confirmUrl}}">আমার সাবস্ক্রিপশন নিশ্চিত করুন</a></p><p style="color:#666;font-size:13px">আপনি সাইন আপ না করে থাকলে এই ইমেইলটি উপেক্ষা করুন, আমরা আর যোগাযোগ করব না। <a href="{{unsubscribeUrl}}">আমাকে কখনো ইমেইল করবেন না</a>।</p>',
    ),
    text: "{{storeName}} নিউজলেটারে সাইন আপ করার জন্য ধন্যবাদ। সাবস্ক্রিপশন নিশ্চিত করুন: {{confirmUrl}}\nআপনি সাইন আপ না করে থাকলে এই ইমেইলটি উপেক্ষা করুন।",
  },
];

export const emailTemplates: EmailTemplate[] = [
  ...newsletterConfirm,
  ...english.map((t) => ({ ...t, locale: "en" })),
  ...bangla.map((t) => ({ ...t, locale: "bn" })),
];

// Creates the templates that don't exist yet; existing ones (edited in admin) are left alone.
export async function ensureEmailTemplates(): Promise<{ created: string[] }> {
  const created: string[] = [];
  const tenantId = currentTenantId();
  for (const t of emailTemplates) {
    const where = { tenantId_key_channel_locale: { tenantId, key: t.key, channel: "EMAIL" as const, locale: t.locale } };
    if (await prisma.notificationTemplate.findUnique({ where, select: { id: true } })) continue;
    await prisma.notificationTemplate.create({
      data: { key: t.key, channel: "EMAIL", locale: t.locale, subject: t.subject, bodyHtml: t.html, bodyText: t.text },
    });
    created.push(`${t.key} (${t.locale})`);
  }
  return { created };
}
