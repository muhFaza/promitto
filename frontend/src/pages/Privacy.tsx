import type { ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { REPO_URL } from '../lib/repo';
import { useAuthStore } from '../stores/auth';

const TEXT = 'text-sm leading-relaxed text-ink-soft';

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <>
      <hr className="my-10" />
      <section className={`space-y-3 ${TEXT}`}>
        <h2 className="font-display text-2xl italic text-ink">{title}</h2>
        {children}
      </section>
    </>
  );
}

function Item({ name, children }: { name: string; children: ReactNode }) {
  return (
    <li className="border-l-2 border-rule pl-4">
      <span className="font-medium text-ink">{name}</span> {children}
    </li>
  );
}

// Short sentences, but every one of them is a promise. Check it against the code
// before changing it, and change it when the code does.
export function Privacy() {
  // This page is public, but most visitors arrive from the Settings link, so the
  // signed-in case is the common one — and /login would only bounce them to /app.
  const signedIn = useAuthStore((s) => s.user !== null);

  return (
    <main className="mx-auto max-w-2xl px-6 pb-24 pt-12">
      <header>
        <h1 className="font-display text-4xl italic leading-none text-ink sm:text-[44px]">
          What Promitto knows about you
        </h1>
        <p className={`mt-4 ${TEXT}`}>
          Promitto sends your WhatsApp messages at the time you choose. One person runs it, on a
          small rented server. It is not a company. There is no support team and no legal team.
        </p>
      </header>

      <Section title="The admin can read your messages">
        <p>
          Promitto sends messages when you are not there. So it must keep the text of your messages
          in a form it can read. After sending, it keeps a copy. There is no secret key that only
          you have.
        </p>
        <p>
          Your messages are not end-to-end encrypted in Promitto. The admin can open everything on
          the server. That includes the messages you scheduled and sent, who they are for, your
          contacts, and the files that link your WhatsApp. Promitto can’t prevent this. Only use it
          if you trust the admin.
        </p>
      </Section>

      <Section title="When you link WhatsApp">
        <p>
          Promitto becomes a linked device, like WhatsApp Web. It can send messages as you. While it
          is connected, it also receives the messages people send you. Promitto only sends what you
          schedule. It does not store the messages you receive. But it has the same access as every
          linked device.
        </p>
        <p>You can end this at any time, in one of these ways:</p>
        <ul className="list-disc space-y-1 pl-5">
          <li>In WhatsApp on your phone, under Settings, Linked devices.</li>
          <li>On the WhatsApp page here, with “Log out of WhatsApp”.</li>
          <li>By deleting your account.</li>
        </ul>
        <p>
          “Disconnect” does not end it. It only stops the connection. The link and its files stay.
        </p>
        <p>
          When you log out of WhatsApp here or delete your account, Promitto asks WhatsApp to remove
          the link. That only works while WhatsApp is connected. If it doesn’t work, your account is
          still deleted, and Promitto can’t try again. So look at Linked devices on your phone
          afterwards. Promitto may be called Chrome (Mac OS) there. If it is still in the list, remove
          it. That always works.
        </p>
      </Section>

      <Section title="What is stored">
        <ul className="space-y-3">
          <Item name="Your account.">
            The email address the admin used for it, and your settings. Your password is stored in a
            form that nobody can read.
          </Item>
          <Item name="Your messages.">
            Everything you schedule, and a copy of everything that was sent. For each message:
            who it is for, the time, if and when WhatsApp delivered it, and the error if it failed.
          </Item>
          <Item name="Your contacts.">
            Names, phone numbers, and if the number is on WhatsApp. If copying contacts is on, they
            come from your WhatsApp. Then Promitto also stores which chats you pinned, and about when
            you last wrote with each contact. You can turn this off and delete the copied contacts in
            Settings.
          </Item>
          <Item name="Your WhatsApp number.">
            Also if it is connected, and when it was last connected.
          </Item>
          <Item name="The files that link your WhatsApp.">
            They also contain a list of the WhatsApp accounts you wrote with. That can be thousands.
            WhatsApp needs this list, so it can’t be deleted alone. Turning off copying contacts does
            not change it. When you unlink WhatsApp, these files are put aside on the server, not
            deleted. When you delete your account, they are deleted.
          </Item>
          <Item name="Where you are signed in.">
            For each device: a cookie, what kind of browser and device it is, when you signed in, and
            when you last used Promitto.
          </Item>
          <Item name="The message you are writing.">
            It is saved in your own browser until you schedule it or sign out.
          </Item>
        </ul>
      </Section>

      <Section title="Who else gets something">
        <p>
          Nobody gets data about you from Promitto. There are no ads and no trackers, and nothing
          counts your visits. Fonts and everything else on the page come from this server.
        </p>
        <p>Promitto and your browser do talk to others in these cases:</p>
        <ul className="list-disc space-y-1 pl-5">
          <li>Promitto talks to WhatsApp, to send your messages.</li>
          <li>
            Profile pictures are on WhatsApp’s servers. When a page shows contacts, your browser gets
            the pictures there.
          </li>
          <li>“Open the chat” opens WhatsApp or its website, when you tap it.</li>
          <li>
            Promitto asks GitHub if there is a newer version, at most every 6 hours. It sends nothing
            about you. Your browser does not do this.
          </li>
        </ul>
      </Section>

      <Section title="How long it is kept">
        <ul className="space-y-3">
          <Item name="Sent and failed messages">
            are deleted after the time you choose in Settings: 7, 30, 60, 90 or 180 days. If you
            choose nothing, it is 180 days. You can’t keep them forever.
          </Item>
          <Item name="Messages that are waiting">are kept until they are sent.</Item>
          <Item name="Cancelled messages">
            are not deleted at once. You don’t see them in Promitto any more, but the text and who it
            was for stay stored for the same time as sent messages.
          </Item>
          <Item name="Repeating messages">
            are kept until you delete them, even after you cancel them. You find them under
            Repeating. What they already sent is kept like other sent messages.
          </Item>
          <Item name="Contacts">are kept until you delete them.</Item>
        </ul>
        <p>
          In Settings you can delete all sent, failed and cancelled messages at once, without waiting.
          Repeating messages you cancelled are not part of that. Delete those under Repeating.
        </p>
      </Section>

      <Section title="There are no backups">
        <p>
          When you delete your account, your contacts, your messages and your WhatsApp link are
          deleted at once and forever. There is no copy. The admin can’t bring anything back.
        </p>
        <p>
          It also means: if the server breaks, everything is gone, and your account too. Don’t keep
          anything here that you need.
        </p>
      </Section>

      <Section title="If you don’t want to trust the admin">
        <p>
          Promitto is open source. You can run your own copy on your own computer and link your own
          phone. Then only you have access. No setting here can do the same.
        </p>
        <p>
          <a
            className="text-accent underline underline-offset-4 hover:text-ink"
            href={REPO_URL}
            target="_blank"
            rel="noreferrer noopener"
          >
            github.com/muhFaza/promitto
          </a>
        </p>
      </Section>

      <Section title="Questions">
        <p>
          You got your account from the person who runs this Promitto. Ask them about anything on
          this page. They can also delete your account and everything in it.
        </p>
      </Section>

      <div className="mt-12 border-t border-rule pt-4">
        <Link
          className="inline-flex min-h-[44px] items-center text-[13px] text-ink-soft underline underline-offset-4 hover:text-ink"
          to={signedIn ? '/app' : '/login'}
        >
          {signedIn ? 'Back to Promitto' : 'Back to sign in'}
        </Link>
      </div>
    </main>
  );
}
