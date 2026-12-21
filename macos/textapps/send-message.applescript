-- Sends one text to one existing Messages conversation. Run by the Matrix text
-- apps service as:  osascript send-message.applescript <chat id> <text>
--
-- This script is fixed. The chat id and the text arrive as arguments and are
-- only ever used as values: nothing here is built from them. It does not
-- activate Messages, type, click, or use System Events. A chat that Messages
-- does not know under exactly this id is refused; it is never looked up by
-- name and never replaced by another recipient or service.
--
-- Errors raised before the send statement start with MATRIX-: the service
-- reads them as proof that nothing was sent.
on run argv
	if (count of argv) is not 2 then error "MATRIX-USAGE" number 9000
	set chatId to item 1 of argv
	set body to item 2 of argv
	try
		tell application "Messages" to set known to (exists chat id chatId)
	on error msg number n
		if n is -1743 then error "MATRIX-NOT-ALLOWED" number 9003
		error "MATRIX-PRECHECK " & n & " " & msg number 9001
	end try
	if not known then error "MATRIX-NO-CHAT" number 9002
	tell application "Messages" to send body to chat id chatId
	return "SUBMITTED"
end run
