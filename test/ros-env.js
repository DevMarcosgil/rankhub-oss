// Imported first by books-qbo.test.js: the ROS full-suite flag must be set before src/config.js is
// snapshotted by any other import, or the /ros routes never mount in the test app.
process.env.ROS_FULL_SUITE = '1';
