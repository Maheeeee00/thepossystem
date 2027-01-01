# Galla POS

A restaurant POS that runs on one PC in the restaurant. Selling does not need internet.

## Start (Windows)
1. Install Node.js LTS (version 22.13 or newer) from https://nodejs.org. This needs internet once.
2. Unzip this folder to a permanent place, such as `C:\GallaPOS`.
3. Double-click `start.bat`. Keep the black window open.
4. In the browser, enter the restaurant name, your name and a PIN.

On Mac or Linux, run `node server.js` and open http://localhost:4000.

To start it with Windows, press Win+R, type `shell:startup`, and put a shortcut to `start.bat` there.

At first start, choose the restaurant setup (12 categories, 16 tables, Rs 50 delivery) or the demo menu for practice.

## First-day checklist
1. Settings: name, address, tax, delivery charge, times, printers and payment QR picture.
2. Menu > Import list: paste rows from Excel as `Category, Item, Price` or `Category, Item, Size, Price`. Then add pictures and tags.
3. Staff: add managers, cashiers, waiters, kitchen staff and riders. Each person who logs in gets their own PIN.
4. Tables: use Edit layout to match the room.
5. Stock (optional): add ingredients, then recipes.
6. Cash: open the shift before taking the first payment.

## Good to know
- Rider cash: assign the rider, take the payment as Cash and tick "has this cash". It leaves the drawer total and shows under Cash until the rider hands it in.
- Future orders print in the kitchen when preparation time starts (30 minutes for takeaway, 45 for delivery, changeable in Settings).
- Cancelling returns ingredients to stock only if cooking has not started.
- Analyst logins see reports only.

## Update from an older version
Close the black window. Copy the new files over the old ones, but keep your `data` folder. Copy `data` somewhere safe first.

## Phones, tablets and a kitchen screen
Connect them to the same Wi-Fi as the main PC. Open the "Other devices" address shown in the black window. If Windows asks about the firewall, allow private networks only. Do not open this port to the internet. Give the main PC and printers fixed addresses in the router.

## Printers
Use network (LAN) thermal printers that support ESC/POS. Enter their addresses under Settings. If a printer is off, tickets wait and print later. Without a network printer, "Print bill" uses the browser's print window. Printed tickets support English letters only.

## Demo
The main page of the Vercel site (`web/index.html`) is a demo of the whole POS with sample data. It needs no password and no database. It runs inside each visitor's browser, and refreshing starts it again. Staff logins in the demo use PIN 1234. You can also double-click `web/index.html` to show it without internet. After changing the POS, run `npm install` and `npm run demo` to rebuild it.

## Put the owner dashboard online (GitHub and Vercel)
The POS itself stays on the restaurant PC, because Vercel cannot reach your printers or work without internet. Only the owner dashboard goes on Vercel.

1. Create a new **private** GitHub repository. In this folder run:

       git init
       git add .
       git commit -m "Galla POS"
       git branch -M main
       git remote add origin https://github.com/YOUR-NAME/YOUR-REPO.git
       git push -u origin main

   The `data` folder and `.env` files are skipped automatically. If you upload through the GitHub website instead, do not upload `data` or `node_modules`.
2. In Vercel choose Add New > Project and import the repository. Leave the build settings as they are.
3. Add an environment variable `OWNER_PASSWORD` with a password of 12 characters or more.
4. In the project's Storage tab, connect a Postgres database such as Neon. It adds `DATABASE_URL` by itself.
5. Redeploy, open the site address with `/owner` at the end, and log in.
6. Press Add branch. Copy the address (without `/owner`) and key into the restaurant POS under Settings > Online owner dashboard. Use the main production address, not a preview address.

Vercel's free Hobby plan is for personal, non-commercial use, so a real restaurant needs the Pro plan. Customer names, phones, addresses and order notes are not sent online.

To use your own server instead: `MODE=cloud OWNER_PASSWORD="a long password" node server.js`, behind HTTPS.

## Data and backups
Everything is in the `data` folder. A backup is made daily in `data/backups`, and the last 14 are kept. Copy that folder to a USB drive or another PC regularly, because a broken disk would lose both. To restore, stop the program, delete `data/shop.db`, `shop.db-wal` and `shop.db-shm`, then copy a backup to `data/shop.db`.

## Not included yet
- Automatic JazzCash, Easypaisa, Raast or card confirmation. The cashier checks the payment and records it.
- PRA or FBR tax invoices.
- Automatic Raast terminal pairing, customer ordering app, live rider tracking and delivery distance.
- More than one cash drawer open at the same time.
- Changing the menu from the online dashboard.
