-- Health check for the Matrix text apps service. It sends nothing.
-- Run as:  osascript probe-messages.applescript [<chat id> ...]
-- It asks Messages whether it knows each given chat id and prints
-- "ADDRESSABLE <n> OF <m>". With no ids it only proves that this program is
-- allowed to talk to Messages at all.
on run argv
	set n to 0
	try
		tell application "Messages"
			count chats
			repeat with chatId in argv
				if (exists chat id (chatId as text)) then set n to n + 1
			end repeat
		end tell
	on error msg number errNo
		if errNo is -1743 then error "MATRIX-NOT-ALLOWED" number 9003
		error "MATRIX-PRECHECK " & errNo & " " & msg number 9001
	end try
	return "ADDRESSABLE " & n & " OF " & (count of argv)
end run
