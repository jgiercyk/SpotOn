SPOT ON
=======

Spot On is a dashboard for amateur radio operators. It shows
stations being "spotted" on the air right now, plus special events,
nets, contests, news and propagation (band conditions), all in one
web page on your own PC.

It runs on your PC. Your settings stay on your PC, but a few
things are sent out so that Spot On can work:

 * Your callsign is sent to the DX cluster and the Reverse Beacon
   Network when Spot On logs in to them (they ask for it, like a
   name at the door).
 * If you turn on QRZ lookups, your QRZ username and password go
   to QRZ.com, and each callsign you look up is sent there too.
 * A park you click on is looked up at pota.app.
 * If you typed a Home Grid Square, the first four characters
   of it and of the eight squares around it (for example FN20)
   are sent to PSK Reporter, so the band strip can show what
   is being heard near you right now. Your callsign is not
   sent there.
 * When you choose "Check for updates" in the Help menu, Spot On
   asks its download page (on github.com) for the newest
   version number. Nothing about you is sent.
 * The tabs load their lists (spots, special events, nets, news,
   contests, band conditions, DMR activity, the SKCC member
   list, the shortwave schedule) from the websites
   named on each tab.

Nothing else you type leaves your PC.

The live band activity comes from PSK Reporter:
Data from PSK Reporter by Philip Gladstone. Live spots from
mqtt.pskreporter.info by Tom Fanning M0LTE.

The shortwave schedule comes from the EiBi lists by
Eike Bierwirth (www.eibispace.de). Transmitter power
comes from the HFCC public schedule (new.hfcc.org).


IF YOU INSTALLED SPOT ON WITH ITS SETUP PROGRAM
-----------------------------------------------

Everything is already in place. You do not need the steps below.

 * To start Spot On, double-click the "Spot On" icon on the
   desktop, or find "Spot On" in the Start menu.
 * To change your callsign, QRZ login or logbook, press
   Configure at the top left of Spot On.
 * For a Quick Start, the full User Manual and a one-page
   Quick Reference Sheet to print, press Help at the top
   of Spot On. The Help menu also shows which version you
   are running and can check for a newer one.
 * To remove Spot On, open the Start menu, find "Spot On" and
   choose "Uninstall Spot On". It asks whether to keep your
   settings.

The rest of this file is for a copy of Spot On that was given to
you as a plain folder.


WHAT YOU NEED
-------------

 * A Windows 10 or Windows 11 PC with an internet connection.

 * A free program called Node.js. Spot On needs it to run.

   If the folder you were given contains a folder named "node",
   you can skip this step. Otherwise, do this once:

     1. Open the web page  nodejs.org
     2. Click the big green button marked "LTS" to download it.
     3. Open the file you downloaded and click Next until it is
        finished. Keep all the choices as they are.
     4. Restart the PC.

 * The "node_modules" folder must be inside the Spot On folder,
   next to the file start-dxspots. The person who gave you Spot On
   should have included it. If they did not, do these two things
   (once, with the internet connected):

     1. Open the Spot On folder, click in the address bar at the
        top of the window, type  cmd  and press Enter.
        A black window opens.
     2. Type  npm install  and press Enter. Wait until the
        words stop moving and you see the prompt again, then
        close the black window.


HOW TO START
------------

Double-click the file  start-dxspots  in the Spot On folder.

Nothing else appears on screen: no black window. After a few
seconds your web browser opens with Spot On in it.
The first start can take longer, so please be patient.


THE FIRST THREE THINGS TO DO
----------------------------

 1. The first time, Spot On asks for your callsign. Type it in
    the box and save.

 2. Press the "Connect" button at the top. Spots start to appear
    in the table below it.

 3. Look at the tabs across the top (Live Spots, POTA, Special
    Events, Active Nets, News, Contests and others). Click one
    to see what is on it. You can drag a tab to a new place to
    put the tabs in the order you like.


HOW TO STOP
-----------

Close the Spot On tab (or the whole browser window). About 15
seconds later Spot On shuts itself down. There is nothing else
to close. (If the browser never showed Spot On after you started
it, Spot On also stops by itself after 5 minutes.)

To use Spot On again, double-click start-dxspots again.


IF NOTHING HAPPENS
------------------

Spot On shows a small message window when it cannot start. It
says what is wrong:

 * "Node.js is not installed"
     Do the Node.js step under WHAT YOU NEED above, restart the
     PC, then double-click start-dxspots again.

 * "node_modules folder is missing"
     Do the node_modules step under WHAT YOU NEED above.

 * "another program is already using port ..."
     Another program on your PC is using the place Spot On
     needs. Restart the PC and try again. If it keeps
     happening, send a message to the person who gave you
     Spot On.

 * "Spot On did not start within 30 seconds"
     Wait a minute and double-click start-dxspots again. If it
     still does not start, see the next paragraph.

Spot On keeps a diary of what it did in the file  spoton.log
inside the Spot On folder. (The diary from the time before is
kept as spoton.previous.log.) If you need help, send the file
spoton.log to the person who gave you Spot On.

If Spot On opens but a tab says a source is down, the problem is
usually that website or your internet connection. It tries again
by itself.


EXTRAS (OPTIONAL)
-----------------

 * QRZ callsign lookups: needs your own QRZ XML subscription
   login. Enter it in Configure.

 * Dupe checking (have I worked this station already?): needs
   Ham Radio Deluxe on the same PC. Turn it on in Configure and
   point it at your logbook.

Everything works without these.
