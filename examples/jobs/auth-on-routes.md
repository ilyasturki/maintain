Every route that changes data checks who is asking.

Look at each HTTP route or handler that creates, updates or deletes something (POST, PUT, PATCH, DELETE, or a GET that has side effects). Report each one that runs without first checking the caller's identity or permission, for example a token, a session, a signed header or a role test. Skip routes that are deliberately public, such as a login or a webhook with its own signature check, when the code shows that. Quote the line that handles the route.
