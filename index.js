import TelegramBot from "node-telegram-bot-api";
import express from "express";
import Stripe from "stripe";
import bodyParser from "body-parser";

const SECRETS = {
  DOMAIN_URL: "http://localhost:3000",
  TELEGRAM_BOT_TOKEN: "YOUR TELEGRAM BOT TOKEN HERE",
  STRIPE_SECRET_KEY: "YOUR STRIPE SECRET KEY HERE",
  STRIPE_WEBHOOK_SECRET: "YOUR STRIPE WEBHOOK SECRET HERE",
};

const {
  DOMAIN_URL,
  TELEGRAM_BOT_TOKEN,
  STRIPE_SECRET_KEY,
  STRIPE_WEBHOOK_SECRET,
} = SECRETS;

const bot = new TelegramBot(TELEGRAM_BOT_TOKEN, { polling: true });
const stripe = new Stripe(STRIPE_SECRET_KEY);
const app = express();

const users = {}; // temporary in-memory store { chatId: { step, phone, dues } }

// Dummy data for dues
const maintenanceDues = {
  9876543210: [
    { month: "June 2025", amount: 1000 },
    { month: "July 2025", amount: 800 },
  ],
  9998887776: [{ month: "August 2025", amount: 1200 }],
};

// --- Telegram Command: /pay ---
bot.onText(/\/pay/, async (msg) => {
  const chatId = msg.chat.id;
  users[chatId] = { step: "ASK_PHONE_PAY" };
  bot.sendMessage(chatId, "Please enter your registered mobile number to pay:");
});

// --- Telegram Command: /report ---
bot.onText(/\/report/, async (msg) => {
  const chatId = msg.chat.id;
  users[chatId] = { step: "ASK_PHONE_REPORT" };
  bot.sendMessage(
    chatId,
    "Please enter your registered mobile number to report a problem:"
  );
});

// --- Capture User Reply ---
bot.on("message", async (msg) => {
  const chatId = msg.chat.id;
  const userState = users[chatId];

  if (!userState) return;

  if (userState.step.includes("ASK_PHONE")) {
    const phone = msg.text.trim();
    const dues = maintenanceDues[phone];

    switch (userState.step) {
      case "ASK_PHONE_PAY": {
        if (!dues) {
          bot.sendMessage(chatId, "❌ No dues found for this number.");
          delete users[chatId];
          return;
        }

        users[chatId] = { phone, dues };

        const total = dues.reduce((sum, d) => sum + d.amount, 0);
        let message = "📅 Pending Dues:\n\n";
        dues.forEach((d) => (message += `${d.month}: ₹${d.amount}\n`));
        message += `\nTotal: ₹${total}\n\nPress 'Pay' to proceed.`;

        // Send "Pay" button
        bot.sendMessage(chatId, message, {
          reply_markup: {
            inline_keyboard: [
              [{ text: "💳 Pay Now", callback_data: "PAY_NOW" }],
            ],
          },
        });
        break;
      }
      case "ASK_PHONE_REPORT": {
        users[chatId].phone = msg.text.trim();
        users[chatId].step = "AWAITING_PROBLEM_DESCRIPTION";
        bot.sendMessage(
          chatId,
          "What problem are you facing? Be as descriptive as possible"
        );
        // After user replies to this message i want to use fetch() and send an API call to another service
        break;
      }
      default:
        break;
    }
  } else if (userState.step === "AWAITING_PROBLEM_DESCRIPTION") {
    const problemDescription = msg.text.trim();
    const query = `From Resident ${userState.phone}: ${problemDescription}`;
    console.log("Making call to langflow to report problem: " + query);
    fetch(
      "http://localhost:7860/api/v1/webhook/9bb62661-28c9-415b-935a-da4d85c97d7e",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ query, chatId: String(chatId) }),
      }
    ).finally(() => {
      console.log("Deleting user step");
      delete users[chatId];
    });
  }
});

// --- Handle Pay Button ---
bot.on("callback_query", async (query) => {
  const chatId = query.message.chat.id;
  const user = users[chatId];
  if (query.data !== "PAY_NOW" || !user) return;

  const total = user.dues.reduce((sum, d) => sum + d.amount, 0);

  // Create Stripe Checkout Session
  const session = await stripe.checkout.sessions.create({
    payment_method_types: ["card"],
    mode: "payment",
    line_items: user.dues.map((due) => ({
      price_data: {
        currency: "inr",
        product_data: { name: `Maintenance - ${due.month}` },
        unit_amount: due.amount * 100, // in paisa
      },
      quantity: 1,
    })),
    success_url: `${DOMAIN_URL}/success?session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${DOMAIN_URL}/cancel`,
    metadata: {
      chatId: String(chatId),
      phone: user.phone,
    },
  });

  bot.sendMessage(
    chatId,
    "✅ Click the button below to complete your payment:",
    {
      reply_markup: {
        inline_keyboard: [[{ text: "💰 Pay Securely Now", url: session.url }]],
      },
    }
  );
});

// --- Webhooks (optional for Stripe) ---
app.post(
  "/webhook",
  bodyParser.raw({ type: "application/json" }),
  async (req, res) => {
    const sig = req.headers["stripe-signature"];

    let event;

    try {
      event = stripe.webhooks.constructEvent(
        req.body,
        sig,
        STRIPE_WEBHOOK_SECRET
      );
    } catch (err) {
      console.error("⚠️  Webhook signature verification failed.", err.message);
      return res.status(400).send(`Webhook Error: ${err.message}`);
    }

    // ✅ Handle event types
    if (event.type === "checkout.session.completed") {
      const session = event.data.object;
      const { chatId, phone } = session.metadata;

      // Send Telegram confirmation
      try {
        await bot.sendMessage(
          chatId,
          `✅ Payment Successful!\n\nPhone: ${phone}\nAmount Paid: ₹${(
            session.amount_total / 100
          ).toFixed(2)}\n\nThank you for paying your maintenance dues 🙏`
        );
      } catch (err) {
        console.error("Error sending Telegram message:", err);
      }
    }

    res.status(200).json({ received: true });
  }
);

// Normal Routes
app.use(express.json());

app.get("/", (req, res) => {
  res.send("Hello World!");
});

app.get("/success", async (req, res) => {
  res.send("✅ Payment Successful (Test Mode)");
});

app.get("/cancel", async (req, res) => {
  res.send("❌ Payment Cancelled");
});

app.get("/problem_report", async (req, res) => {
  const chatId = req?.query?.chatId;
  const message = req?.query?.text ?? "None";
  if (!chatId) res.status(404).send("Error: No Chat ID found");
  try {
    console.log("Sending message to telegram", chatId, message);
    await bot.sendMessage(chatId, message);
  } catch (e) {
    console.error("Error sending Telegram message:", err);
  }
  res.status(200).send("📝 Report Sent to User");
});

app.post("/send_message", async (req, res) => {
  const chatId = req?.query?.chatId;
  const message = req?.body?.message ?? "None";
  try {
    console.log(`Sending: ${message} to chatId: ${chatId}`);
    await bot.sendMessage(chatId, message);
  } catch (e) {
    console.error("Error sending Telegram message:", e);
  }
});

// Start Express server
app.listen(3000, () => console.log("Server running on port 3000"));
