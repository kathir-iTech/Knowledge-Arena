export const firebaseConfig = {
  "projectId": process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID?.trim() || "studio-4092189688-c74a7",
  "appId": process.env.NEXT_PUBLIC_FIREBASE_APP_ID?.trim() || "1:651059136924:web:0070ef26644101f9fb2059",
  "apiKey": process.env.NEXT_PUBLIC_FIREBASE_API_KEY?.trim() || "AIzaSyDnqpDkmttNbyPcZadBKMOrPjZLSN0SNyo",
  "authDomain": process.env.NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN?.trim() || "studio-4092189688-c74a7.firebaseapp.com",
  "databaseURL": process.env.NEXT_PUBLIC_FIREBASE_DATABASE_URL?.trim() || "https://studio-4092189688-c74a7-default-rtdb.firebaseio.com",
  "messagingSenderId": process.env.NEXT_PUBLIC_FIREBASE_MESSAGING_SENDER_ID?.trim() || "651059136924"
};
